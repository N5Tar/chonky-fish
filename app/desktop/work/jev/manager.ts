import { lstatSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type { DecisionReply } from '../algorithms/jev-choice.ts'
import { totalBytes, installModel, verifyModel, type InstallModelOptions } from './installer.ts'
import { openWorker, probeGpu, type JevBackend, type JevWorker } from './worker.ts'

export type JevMode = 'auto' | 'cpu' | 'gpu'
export type JevPhase = 'absent' | 'downloading' | 'verifying' | 'loading' | 'ready' | 'idle' | 'sleeping' | 'error'

export interface QuickDecisionRequest {
  requestId?: string
  type?: string
  action?: string
  mode?: string
  idleMinutes?: number
  parallelism?: number
}

export interface QuickDecisionStatus {
  installed: boolean
  enabled: boolean
  phase: JevPhase
  received: number
  total: number
  error: string
  parallelism: number
  mode: JevMode
  idleMinutes: number
  detecting: boolean
  gpu: string | null
  gpuBackend: string
  fallback: boolean
  maxTabs: number
  active: number
  capacity: number | undefined
  idleOptions: readonly number[]
  switching: boolean
  backend: JevBackend | null
  cancellable: boolean
  running: boolean
  allowed: boolean
}

export interface QuickDecisionResponse {
  requestId: string | undefined
  ok: boolean
  error?: string
  quickDecision?: QuickDecisionStatus
}

export interface QuickDecisionLease {
  readonly worker: {
    readonly alive: boolean
    readonly backend: JevBackend | undefined
    readonly capacity: number
    decide(stateText: string, question: string, choices: readonly string[], caller?: AbortSignal): Promise<DecisionReply>
  }
  readonly signal: AbortSignal
  release(): void
}

export interface QuickDecisionOptions {
  install?: (dir: string, options?: InstallModelOptions) => Promise<void>
  verify?: (dir: string, signal?: AbortSignal) => Promise<boolean>
  launch?: (dir: string, signal: AbortSignal, lost?: () => void, backend?: JevBackend) => Promise<JevWorker>
  probe?: (signal?: AbortSignal) => Promise<string | null>
  gpuBackend?: string
}

export interface QuickDecisionManager {
  handle(request: QuickDecisionRequest): Promise<QuickDecisionResponse>
  status(): QuickDecisionStatus
  decide(stateText: string, question: string, choices: readonly string[], caller?: AbortSignal): Promise<DecisionReply>
  decideReady(stateText: string, question: string, choices: readonly string[], caller?: AbortSignal): Promise<DecisionReply>
  readonly parallelism: number
  acquire(): Promise<QuickDecisionLease | undefined>
  readonly requested: boolean
  close(): Promise<void>
  onCapacityChange?: () => void
  onStateChange?: () => void
}

interface SavedPreference {
  enabled?: unknown
  mode?: unknown
  idleMinutes?: unknown
  parallelism?: unknown
}

interface ActiveJob {
  readonly action: string
  readonly controller: AbortController
  done?: Promise<void>
}

interface ManagerState {
  installed: boolean
  enabled: boolean
  phase: JevPhase
  received: number
  total: number
  error: string
  parallelism: number
  mode: JevMode
  idleMinutes: number
  detecting: boolean
  gpu: string | null
  gpuBackend: string
  fallback: boolean
}

const config = DESKTOP.work.jevModel
const actions = new Set(['status', 'install', 'cancel', 'enable', 'disable', 'configure'])
const isMode = (value: unknown): value is JevMode => value === 'auto' || value === 'cpu' || value === 'gpu'
const validIdle = (minutes: unknown): minutes is number => typeof minutes === 'number' && config.idleMinutes.includes(minutes)
const defaultGpuBackend = (): string => process.platform === 'darwin' ? 'Metal' : 'Vulkan'
const validRequestId = /^[\w.:-]+$/

function preference(file: string): SavedPreference {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return {}
  if (!info.isFile() || info.nlink !== 1 || info.size > 512) throw Error('本机快速决策设置文件不可用。')
  return JSON.parse(readFileSync(file, 'utf8')) as SavedPreference
}

function persist(file: string, { mode, idleMinutes, parallelism }: Pick<ManagerState, 'mode' | 'idleMinutes' | 'parallelism'>, enabled: boolean): void {
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify({ enabled, mode, idleMinutes, parallelism }), { flag: 'wx', mode: 0o600 })
  try { renameSync(temp, file) } finally { rmSync(temp, { force: true }) }
}

// A single inference context for this local workbench. No network during restore.
// The user preference becomes active only after verification and a successful self-test.
export function quickDecisions(
  home: string,
  allowed: () => boolean,
  {
    install = installModel,
    verify = verifyModel,
    launch = openWorker,
    probe = probeGpu,
    gpuBackend = defaultGpuBackend(),
  }: QuickDecisionOptions = {},
): QuickDecisionManager {
  const dir = join(home, config.directory), file = join(home, config.preference)
  const state: ManagerState = {
    installed: false, enabled: false, phase: 'absent', received: 0, total: totalBytes, error: '',
    parallelism: DESKTOP.work.browserParallelism, mode: 'auto', idleMinutes: config.defaultIdleMinutes,
    detecting: true, gpu: null, gpuBackend, fallback: false,
  }
  let worker: JevWorker | undefined
  let lifetime: AbortController | undefined
  let job: ActiveJob | undefined
  let standby: NodeJS.Timeout | undefined
  let closed = false
  let active = 0
  let stateChanged: (() => void) | undefined
  let authorizationRevoked = false
  function notifyStateChange(): void {
    try { stateChanged?.() } catch { /* State observers cannot affect JEV operations. */ }
  }
  let drainingSwitch: PromiseWithResolvers<void> | undefined
  let access = new AbortController()
  const validCount = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= DESKTOP.work.browserMaxTabs

  function revoke(): void {
    access.abort()
    access = new AbortController()
    drainingSwitch?.resolve()
    drainingSwitch = undefined
    switching = false
  }

  const hardware = new AbortController()
  const detected = probe(hardware.signal).catch(() => null).then(name => {
    state.gpu = name || null
    state.detecting = false
  })
  let draining: Promise<void> | undefined
  let idleSince = 0
  let switching = false
  const target = (): JevBackend => state.mode !== 'cpu' && state.gpu ? 'gpu' : 'cpu'
  const running = (): boolean => Boolean(worker?.alive)

  function fail(error: unknown): void {
    revoke()
    const safe = error instanceof Error && !('code' in error && error.code) && /^[\u4e00-\u9fff]/.test(error.message)
    Object.assign(state, { enabled: false, phase: 'error' as const, error: safe ? error.message.slice(0, 150) : '本地模型无法启动，请重试或修复安装。' })
    notifyStateChange()
  }

  // Count only live decisions, including queued work. Page loads hold no model slot.
  // Polling settings never changes the time of last use.
  function scheduleIdle(reset = true): void {
    clearTimeout(standby)
    if (active || closed || !running()) return
    if (reset) idleSince = Date.now()
    const timeout = state.enabled ? state.idleMinutes * 60000 : config.standbyMs
    if (!timeout) return
    const owner = lifetime
    standby = setTimeout(() => {
      if (owner !== lifetime || active || !running()) return
      state.phase = state.enabled ? 'sleeping' : 'idle'
      void unload()
      notifyStateChange()
    }, Math.max(0, idleSince + timeout - Date.now()))
    standby.unref()
  }

  async function unload(): Promise<void> {
    clearTimeout(standby)
    const current = worker
    worker = undefined
    const prev = lifetime
    lifetime = undefined
    if (current) draining = current.close()
    prev?.abort()
    await draining
  }

  function start(action: string): void {
    const controller = new AbortController()
    const signal = controller.signal
    const downloading = action === 'install'
    const working: ActiveJob = { action, controller }
    job = working
    clearTimeout(standby)
    Object.assign(state, { phase: downloading ? 'downloading' : 'verifying', received: 0, error: '' })
    const check = (): void => {
      signal.throwIfAborted()
      if (closed || job !== working) throw Error('任务已取消。')
      if (action !== 'inspect' && !allowed()) throw Error('网页自动化权限已关闭。')
    }
    working.done = (async () => {
      try {
        if (downloading) {
          await install(dir, { signal, progress(p) { check(); Object.assign(state, p) } })
          state.installed = true
          persist(file, state, false)
        } else {
          state.installed = await verify(dir, signal)
          if (!state.installed) {
            if (action === 'inspect') { state.phase = 'absent'; return }
            throw Error('模型缺失或校验失败，请重新安装。')
          }
        }
        check()
        state.received = totalBytes
        if (action === 'inspect') { state.phase = 'idle'; return }
        state.phase = 'loading'
        await unload()
        if (state.mode !== 'cpu') await detected
        check()
        lifetime = controller
        const lost = (): void => {
          if (lifetime === controller) {
            controller.abort()
            fail(Error('决策进程意外退出，浏览器已恢复 Agent 模式。'))
          }
        }
        state.fallback = state.mode === 'gpu' && !state.gpu
        const backend = target()
        try {
          worker = await launch(dir, signal, lost, backend)
        } catch (e) {
          check()
          if (backend !== 'gpu') throw e
          state.fallback = true
          worker = await launch(dir, signal, lost, 'cpu')
        }
        check()
        if (!worker || !running()) throw Error('模型加载失败。')
        if (worker.device) state.gpu = worker.device
        if (action === 'enable') persist(file, state, true)
        state.enabled = action !== 'install' && action !== 'standby'
        state.phase = 'ready'
        scheduleIdle()
        notifyStateChange()
      } catch (e) {
        const cancelled = signal.aborted
        await unload()
        if (cancelled && state.phase !== 'error') {
          state.enabled = false
          state.phase = state.installed ? 'idle' : 'absent'
          state.received = state.installed ? totalBytes : 0
        } else if (!cancelled) fail(e)
      } finally {
        if (job === working) job = undefined
        notifyStateChange()
      }
    })()
  }

  try {
    const saved = preference(file)
    if (validCount(saved.parallelism)) state.parallelism = saved.parallelism
    if (isMode(saved.mode)) state.mode = saved.mode
    if (validIdle(saved.idleMinutes)) state.idleMinutes = saved.idleMinutes
    if (saved.enabled === true && allowed()) start('restore')
    else if (lstatSync(dir, { throwIfNoEntry: false })) start('inspect')
  } catch { fail(Error('无法读取快速决策设置。')) }

  function status(): QuickDecisionStatus {
    const authorized = !closed && allowed()
    if (authorized) authorizationRevoked = false
    if (!authorized && !closed && !authorizationRevoked && (state.enabled || running() || (job && job.action !== 'inspect'))) {
      authorizationRevoked = true
      revoke()
      job?.controller.abort()
      state.enabled = false
      state.phase = state.installed ? 'idle' : 'absent'
      void unload()
      notifyStateChange()
    }
    return {
      ...state, maxTabs: DESKTOP.work.browserMaxTabs, active, capacity: worker?.capacity,
      idleOptions: config.idleMinutes, switching, backend: running() && worker ? worker.backend : null,
      cancellable: job?.action === 'install', running: running(), allowed: authorized, enabled: authorized && state.enabled,
    }
  }

  function configure(mode: JevMode, idleMinutes: number, parallelism = state.parallelism): void {
    const changed = mode !== state.mode
    persist(file, { mode, idleMinutes, parallelism }, state.enabled)
    Object.assign(state, { mode, idleMinutes, parallelism })
    if (state.enabled && state.phase === 'sleeping' && idleMinutes === 0) {
      start('wake')
      return
    }
    if (changed) {
      state.fallback = false
      switching = running() && worker !== undefined && worker.backend !== target()
      if (switching && active) drainingSwitch ??= Promise.withResolvers<void>()
      if (!switching) { drainingSwitch?.resolve(); drainingSwitch = undefined }
      if (switching && !active) {
        switching = false
        start(state.enabled ? 'switch' : 'standby')
        return
      }
    }
    notifyStateChange()
    scheduleIdle(false)
  }

  async function handle(request: QuickDecisionRequest): Promise<QuickDecisionResponse> {
    const { requestId, action } = request
    const settings = action === 'configure'
    const allowedKeys = settings ? ['requestId', 'type', 'action', 'mode', 'idleMinutes', 'parallelism'] : ['requestId', 'type', 'action']
    if (closed || typeof action !== 'string' || !actions.has(action) || Object.keys(request).some(k => !allowedKeys.includes(k)) ||
        (settings && (!isMode(request.mode) || !validIdle(request.idleMinutes) || (request.parallelism !== undefined && !validCount(request.parallelism)))) ||
        typeof requestId !== 'string' || !validRequestId.test(requestId) || requestId.length > DESKTOP.work.maxRequestIdChars) {
      return { requestId, ok: false, error: '快速决策请求无效。' }
    }
    try {
      if (settings) {
        if (!allowed() || job || state.detecting) return { requestId, ok: false, error: '请在模型准备完成后再更改设置。' }
        if (request.mode === 'gpu' && !state.gpu && state.mode !== 'gpu') return { requestId, ok: false, error: '未检测到可用的 GPU。' }
        configure(request.mode as JevMode, request.idleMinutes as number, request.parallelism)
        serviceManager.onCapacityChange?.()
      } else if (action === 'disable') {
        revoke()
        state.enabled = false
        job?.controller.abort()
        lifetime?.abort()
        await job?.done
        await unload()
        state.phase = state.installed ? 'idle' : 'absent'
        state.error = ''
        persist(file, state, false)
        notifyStateChange()
      } else if (action === 'cancel') {
        if (job?.action === 'install') {
          job.controller.abort()
          await job.done
        }
      } else if (action !== 'status') {
        if (!allowed()) return { requestId, ok: false, error: '请先启用内嵌浏览器和网页自动化。' }
        if (!job && !running()) start(action)
        else if (!job && action === 'enable') {
          persist(file, state, true)
          state.enabled = true
          scheduleIdle()
        }
      }
      return { requestId, ok: true, quickDecision: status() }
    } catch {
      return { requestId, ok: false, error: '无法保存快速决策设置，请检查目录权限。' }
    }
  }

  async function ready(): Promise<boolean> {
    if (drainingSwitch) await drainingSwitch.promise
    if (!job && status().enabled && state.phase === 'sleeping') start('wake')
    if (job && ['restore', 'enable', 'wake', 'switch'].includes(job.action)) await job.done
    return status().enabled && running() && !job
  }

  // The service survives an idle unload or a device change. Neither a tab
  // nor a conversation receives a reference to a native inference context.
  async function runDecision(stateText: string, question: string, choices: readonly string[], caller: AbortSignal | undefined, wake: boolean): Promise<DecisionReply> {
    const permit = access.signal
    if (wake ? !await ready() : (() => {
      const current = status()
      return !current.allowed || !current.installed || !current.enabled || current.phase !== 'ready' ||
        !current.running || current.switching || !worker
    })()) throw Error('本地决策服务不可用。')
    const activeWorker = worker
    if (!activeWorker) throw Error('本地决策服务不可用。')
    permit.throwIfAborted()
    caller?.throwIfAborted()
    clearTimeout(standby)
    active++
    try {
      const reply = await activeWorker.decide(stateText, question, choices, caller)
      if (!wake) {
        permit.throwIfAborted()
        caller?.throwIfAborted()
        const current = status()
        if (closed || worker !== activeWorker || !current.allowed || !current.enabled || current.phase !== 'ready' || !current.running || current.switching) {
          throw Error('本地决策服务状态已变化。')
        }
      }
      return reply
    } finally {
      active--
      if (!active && switching && !closed && status().enabled && !job) {
        switching = false
        start('switch')
        drainingSwitch?.resolve()
        drainingSwitch = undefined
      } else scheduleIdle()
    }
  }
  const decide = (stateText: string, question: string, choices: readonly string[], caller?: AbortSignal): Promise<DecisionReply> =>
    runDecision(stateText, question, choices, caller, true)
  // This path never calls ready() and cannot wake a sleeping model.
  const decideReady = (stateText: string, question: string, choices: readonly string[], caller?: AbortSignal): Promise<DecisionReply> =>
    runDecision(stateText, question, choices, caller, false)

  const service: QuickDecisionLease['worker'] = {
    decide,
    get alive() { return running() },
    get backend() { return worker?.backend },
    get capacity() { return worker?.capacity || 1 },
  }

  const serviceManager: QuickDecisionManager = {
    handle, status, decide, decideReady,
    set onStateChange(listener: (() => void) | undefined) { stateChanged = listener },
    get parallelism() { return state.parallelism },
    async acquire() {
      if (closed) return undefined
      const permit = access.signal
      if (!await ready() || permit.aborted) return undefined
      return { worker: service, signal: permit, release() {} }
    },
    get requested() { return !closed && allowed() && (state.enabled || job?.action === 'restore' || job?.action === 'enable') },
    async close() {
      closed = true
      revoke()
      hardware.abort()
      job?.controller.abort()
      await job?.done
      await unload()
    },
  }
  return serviceManager
}
