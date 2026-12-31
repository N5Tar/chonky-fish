import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { Socket } from 'node:net'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { toolChannel, shellInstructions } from './tool-socket.ts'
import { evaluateWaitHealth, formatSilentHint } from './algorithms/background.ts'
import type {
  BackgroundClock,
  BackgroundEvent,
  BackgroundGroup,
  BackgroundItem,
  WaitHealthLimits,
} from './background-types.ts'

const { files, work } = DESKTOP
const limits = work.background
// Scoped alternative to t3_background_wait for CLIs without a native shell roster.
// The work host only observes an already-authorized CLI child. It neither
// executes instructions from this socket nor signals a peer-supplied pid.
const instructions = `For a long finite command whose result you need (build, tests, timed wait), run it once through the shell as "$CHONKYFISH_WAIT" run executable arg... (for pipelines use /bin/sh -c '...'). On a taskId reply, finish this turn once other independent work is done. ChonkyFish displays the task and resumes you with the exit status and output. Do not poll, repeat the job, or claim it succeeded before receiving the result. To mark already-running commands, use "$CHONKYFISH_WAIT" wait taskId... with the provider's command or process IDs and check matched/unmatched. Use release taskId... to clear waits without killing commands. Do not wait on servers or watchers left running. Use normal tools for short commands.`

export interface WaitBridgeOptions {
  readonly limits?: WaitHealthLimits
  readonly clock?: Pick<BackgroundClock, 'now'>
}

export interface WaitBridgeOwner {
  readonly signal: AbortSignal
  readonly background: BackgroundGroup
  readonly onEvent: (event: BackgroundEvent) => void
  readonly onBackgroundChange?: () => void
}

export interface WaitBridgeHandle {
  readonly environment: {
    readonly CHONKYFISH_WAIT: string
    readonly CHONKYFISH_WAIT_SOCKET: string
  }
  readonly instructions: string
  bind(options: WaitBridgeOwner | null, groups?: readonly BackgroundGroup[]): void
  close(): void
}

interface WaitJob {
  readonly id: string
  readonly command: string
  output: string
  progress: string
  outputSeq: number
  lastHeartbeatAt: number
  lastOutputAt: number
  timer: ReturnType<typeof setTimeout> | null
  watchdog: ReturnType<typeof setInterval> | null
  item?: BackgroundItem
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export async function waitBridge(tool: string, options: WaitBridgeOptions = {}): Promise<WaitBridgeHandle | undefined> {
  if (!isAbsolute(tool) || basename(tool) !== files.workWait || !lstatSync(tool).isFile()) return
  const watchdogLimits: Required<WaitHealthLimits> = { ...limits, ...options.limits }
  const nowMs = options.clock?.now ?? Date.now
  const directory = mkdtempSync(join(realpathSync(tmpdir()), files.waitTempPrefix))
  const sockets = new Set<Socket>()
  const jobs = new Map<string, WaitJob>()
  let path = ''
  let current: WaitBridgeOwner | null | undefined
  let retained: readonly BackgroundGroup[] | undefined
  const { server, listen } = toolChannel({}, (socket: Socket) => {
    const owner = current
    if (!owner || owner.signal.aborted) { socket.destroy(); return }
    const activeOwner = owner
    const group = activeOwner.background
    sockets.add(socket)
    socket.setEncoding('utf8')
    socket.setTimeout(work.setupTimeoutMs, () => socket.destroy())
    let line = ''
    let job: WaitJob | undefined
    function update(status: string, exitCode?: number | null, { silentHint = false } = {}): void {
      if (!job) return
      activeOwner.onEvent({
        type: 'step', id: job.id, helper: true, awaited: true, backgroundKind: 'command',
        title: '执行命令', kind: 'command', summary: job.command, detail: job.output, progress: job.progress,
        ...(silentHint && { silentHint: true }),
        ...(job.outputSeq && { outputSeq: job.outputSeq }),
        status, exitCode, discard: job.item?.released,
      })
    }
    function finish(status: string, exitCode: number | null): void {
      if (!job || !jobs.delete(job.id)) return
      if (job.item?.syncProgress) delete job.item.syncProgress
      if (job.timer) clearTimeout(job.timer)
      if (job.watchdog) clearInterval(job.watchdog)
      job.progress = ''
      update(group.stopping ? 'cancelled' : status, exitCode)
    }
    function receive(raw: unknown): void {
      if (!isRecord(raw)) { socket.destroy(); return }
      if (!job) {
        if (current !== activeOwner || activeOwner.signal.aborted || group.detached) { socket.destroy(); return }
        if (typeof raw.waiting === 'boolean') {
          const ids = raw.taskIds
          if (!Array.isArray(ids) || !ids.length || ids.length > limits.maxTasks) {
            socket.destroy()
            return
          }
          const taskIds: string[] = []
          for (const id of ids) {
            if (typeof id !== 'string' || !id.trim() || id.length > work.maxRequestIdChars) {
              socket.destroy()
              return
            }
            taskIds.push(id)
          }
          const tasks: BackgroundItem[] = []
          for (const g of [group, ...(retained ?? [])]) {
            for (const task of g.items.values()) {
              if (task.kind === 'command') tasks.push(task)
            }
          }
          const matched: string[] = []
          const unmatched: string[] = []
          for (const id of new Set(taskIds)) {
            const matches = tasks.filter(task => task.nativeId === id || task.processId === id)
            if (matches.length !== 1) { unmatched.push(id); continue }
            matches[0].awaited = raw.waiting
            matches[0].released = !raw.waiting
            matched.push(id)
          }
          if (matched.length) activeOwner.onBackgroundChange?.()
          socket.end(JSON.stringify({ matched, unmatched }) + '\n')
          return
        }
        if (typeof raw.command !== 'string' || !raw.command.trim() || raw.command.length > limits.commandChars ||
            jobs.size >= limits.maxTasks || group.items.size >= limits.maxTasks) {
          socket.destroy()
          return
        }
        const started = nowMs()
        const activeJob: WaitJob = {
          id: randomUUID(), command: raw.command, output: '', progress: '',
          outputSeq: 0, lastHeartbeatAt: started, lastOutputAt: started, timer: null, watchdog: null,
        }
        job = activeJob
        update('running')
        activeJob.item = group.items.get('step:' + activeJob.id)
        if (!activeJob.item) { socket.destroy(); return }
        activeJob.item.stop = () => { socket.end('stop\n') }
        const syncProgress = (): void => {
          if (!activeJob.timer || !jobs.has(activeJob.id)) return
          clearTimeout(activeJob.timer)
          activeJob.timer = null
          try { update('running') } catch { socket.destroy() }
        }
        activeJob.item.syncProgress = syncProgress
        jobs.set(activeJob.id, activeJob)
        socket.setTimeout(0)
        const probeMs = Math.max(25, Math.min(5000, Math.floor(watchdogLimits.heartbeatTimeoutMs / 4)))
        activeJob.watchdog = setInterval(() => {
          if (!jobs.has(activeJob.id)) return
          const health = evaluateWaitHealth({
            now: nowMs(),
            lastHeartbeatAt: activeJob.lastHeartbeatAt,
            lastOutputAt: activeJob.lastOutputAt,
          }, watchdogLimits)
          if (health.action === 'timeout') {
            activeJob.output = (activeJob.output + '\n[FishWait] 后台任务心跳超时，已自动结束等待。\n').slice(-work.maxStepChars).toWellFormed()
            try { socket.end('stop\n') } catch {}
            finish('failed', null)
            socket.destroy()
            return
          }
          const hint = formatSilentHint(health.silentMs, watchdogLimits.silentWarnMs)
          if (hint !== activeJob.progress) {
            activeJob.progress = hint
            try { update('running', undefined, { silentHint: true }) } catch { socket.destroy() }
          }
        }, probeMs)
        activeJob.watchdog.unref()
        socket.write(JSON.stringify({ taskId: activeJob.id }) + '\n')
        return
      }
      if (!jobs.has(job.id)) return
      if (raw.heartbeat === true) {
        job.lastHeartbeatAt = nowMs()
        return
      }
      if (typeof raw.output === 'string') {
        const nowTs = nowMs()
        job.lastHeartbeatAt = nowTs
        if (raw.output.length > 0) {
          job.lastOutputAt = nowTs
          job.outputSeq += 1
          job.progress = ''
          job.output = (job.output + raw.output).slice(-work.maxStepChars).toWellFormed()
          job.timer ??= setTimeout(() => {
            if (!job) return
            job.timer = null
            try { update('running') } catch { socket.destroy() }
          }, work.pushDelayMs)
        }
      } else if (raw.finished === true) {
        const exitCode = typeof raw.exitCode === 'number' && Number.isSafeInteger(raw.exitCode) ? raw.exitCode : null
        finish(raw.exitCode === 0 ? 'completed' : 'failed', exitCode)
        socket.end()
      } else socket.destroy()
    }
    socket.on('data', chunk => {
      line += chunk
      try {
        let start = 0
        let end: number
        while ((end = line.indexOf('\n', start)) !== -1) {
          if (end - start > limits.maxFrameBytes) { socket.destroy(); return }
          receive(JSON.parse(line.slice(start, end)))
          start = end + 1
        }
        line = start ? line.slice(start) : line
        if (line.length > limits.maxFrameBytes) socket.destroy()
      } catch { socket.destroy() }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      sockets.delete(socket)
      try { finish('failed', null) } catch { group.close(true) }
    })
  })
  server.maxConnections = limits.maxTasks + work.maxPending
  function close(): void {
    current = null
    server.close()
    for (const j of jobs.values()) {
      if (j.timer) clearTimeout(j.timer)
      if (j.watchdog) clearInterval(j.watchdog)
    }
    for (const socket of sockets) socket.destroy()
    rmSync(directory, { recursive: true, force: true })
  }
  try {
    path = listen(directory, files.waitSocket)
    await once(server, 'listening')
  } catch { close(); return }
  return {
    environment: { CHONKYFISH_WAIT: tool, CHONKYFISH_WAIT_SOCKET: path },
    instructions: shellInstructions(instructions),
    bind(options, groups) { current = options; retained = groups },
    close,
  }
}
