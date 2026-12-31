import { setTimeout as delay } from 'node:timers/promises'
import { channel } from 'node:diagnostics_channel'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { workAttachments, workCua, workDetails, workVisual, workAutomation, workIssues, workMcp, workMemories } from './manifest.ts'
import { hasRpcStdio, launchCli, verifiedIdentity } from './cli.ts'
import { codexThreadConfig, isPlainRecord } from './codex-environment.ts'
import { childDisconnected, codexScope, createCodexPool } from './codex-pool.ts'
import { isNativeCommand } from './algorithms/composer.ts'
import { drivers } from './drivers.ts'
import { runTurn } from './protocol/index.ts'
import { createCodexMultiplexer } from './protocol/codex-multiplexer.ts'
import { SessionTransport } from './protocol/rpc.ts'
import type { RpcChild, RuntimeInfo, SteerCallback } from './protocol/rpc-types.ts'
import { createAgentBridge } from './agent-bridge.ts'
import type { BackgroundGroup } from './background-types.ts'
import { workbenchInstructions } from './workbench-instructions.ts'
import type { WorkMcpServerPlan } from './mcp.ts'
import { panelInstructions } from './details/panel-tool.ts'
import { memoryBridge, memoryInstructions } from './memories/tool.ts'
import { shellInstructions } from './tool-socket.ts'
import type { WaitBridgeHandle } from './wait-bridge.ts'
import type {
  CliHandle,
  CliRuntime,
  CodexPool,
  DisconnectReason,
  LaunchCliFn,
  PluginEnabled,
  PoolLease,
  PoolProcess,
  ProjectIdentity,
  ProviderDriver,
  ToolBridgeHandle,
  TurnEvent,
  TurnExecutor,
  TurnExecutorOptions,
  TurnOptions,
  TurnResult,
} from './executor-types.ts'

type AgentBridgeHandle = ReturnType<typeof createAgentBridge>

function isProviderDriver(value: unknown): value is ProviderDriver {
  return typeof value === 'string' && Object.hasOwn(drivers, value)
}

function toRuntimeInfo(runtime: CliRuntime | undefined): RuntimeInfo | undefined {
  if (!runtime) return undefined
  const { generation, ...rest } = runtime
  return generation !== undefined ? { ...rest, generation: String(generation) } : rest
}

function toProjectIdentity(value: unknown): ProjectIdentity | null {
  if (!isPlainRecord(value) || typeof value.path !== 'string') return null
  const id = typeof value.id === 'string' ? value.id : undefined
  const device = typeof value.device === 'string' || typeof value.device === 'number' || value.device === null
    ? value.device : undefined
  const inode = typeof value.inode === 'string' || typeof value.inode === 'number' || value.inode === null
    ? value.inode : undefined
  return { path: value.path, id, device, inode }
}

function toSubagentTurnOptions(
  raw: Record<string, unknown>,
  getRuntime: (id: string) => CliRuntime | undefined,
): TurnOptions | null {
  const { provider, text, signal, onProcess, onEvent } = raw
  const project = toProjectIdentity(raw.project)
  if (!isProviderDriver(provider) || !project || typeof text !== 'string' ||
      !(signal instanceof AbortSignal) || typeof onProcess !== 'function' || typeof onEvent !== 'function') {
    return null
  }
  const instanceId = typeof raw.instanceId === 'string' ? raw.instanceId : undefined
  const processCb = onProcess as (pid: number) => void
  const eventCb = onEvent as (event: TurnEvent) => void
  const canApproveCb = typeof raw.canApprove === 'function' ? raw.canApprove as () => unknown : undefined
  const steerReadyCb = typeof raw.onSteerReady === 'function'
    ? raw.onSteerReady as (steer: SteerCallback) => void : undefined
  return {
    provider,
    instanceId,
    project,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : undefined,
    turnId: typeof raw.turnId === 'string' ? raw.turnId : undefined,
    sessionId: typeof raw.sessionId === 'string' || raw.sessionId === null ? raw.sessionId : undefined,
    model: typeof raw.model === 'string' ? raw.model : undefined,
    effort: typeof raw.effort === 'string' ? raw.effort : undefined,
    text,
    signal,
    handoff: typeof raw.handoff === 'string' ? raw.handoff : undefined,
    workbenchInstructions: typeof raw.workbenchInstructions === 'string' ? raw.workbenchInstructions : undefined,
    memoryInstructions: typeof raw.memoryInstructions === 'string' ? raw.memoryInstructions : undefined,
    injectMemory: typeof raw.injectMemory === 'boolean' ? raw.injectMemory : undefined,
    subagent: typeof raw.subagent === 'boolean' ? raw.subagent : undefined,
    runtime: getRuntime(instanceId ?? provider),
    ...(canApproveCb && { canApprove: () => Boolean(canApproveCb()) }),
    ...(steerReadyCb && { onSteerReady: steer => steerReadyCb(steer) }),
    onProcess: pid => processCb(pid),
    onEvent: event => eventCb(event),
  }
}

interface ExecutorEntry {
  cli: CliHandle
  rpcChild: RpcChild
  transport: SessionTransport
  readonly backgroundGroups: Map<object, BackgroundGroup>
  lease?: PoolLease
  process?: PoolProcess
  shared: boolean
  exclusiveFallback: boolean
  baseIdentity: readonly unknown[]
  instanceId: string
  agent?: AgentBridgeHandle | null
  environment: Record<string, string>
  wait?: WaitBridgeHandle | null
  issue?: ToolBridgeHandle | null
  panel?: ToolBridgeHandle | null
  memory?: ToolBridgeHandle | null
  memoryFingerprint: string | null | undefined
  sessionId?: string
  model?: string
  wakePending?: boolean
  timer?: NodeJS.Timeout
  retire?: () => void
  expire?: () => void
}

interface RecoveryState {
  entry?: ExecutorEntry | null
}

// A CLI inherits the project's cwd and the thread's tool environment at spawn.
// Keep at most one idle thread handle per conversation. Shared Codex processes
// stay resident per compatible scope; exclusive paths remain per-thread.
export function createTurnExecutor(
  enabled: PluginEnabled,
  broker: unknown,
  launch: LaunchCliFn = launchCli,
  mcpFile?: string,
  cuaFile?: string,
  options: TurnExecutorOptions = {},
): TurnExecutor {
  const executorOptions = options
  const sharedCodex = executorOptions.sharedCodex ?? (launch === launchCli)
  const maxIdle = executorOptions.maxIdleProcesses ?? DESKTOP.work.maxIdleProcesses
  const maxEmpty = executorOptions.maxEmptyProcesses ?? DESKTOP.work.maxIdleProcesses
  const idle = new Map<string, ExecutorEntry>()
  const stopping = new Set<Promise<unknown>>()
  let closed = false
  let pool: CodexPool | undefined

  function ensurePool(): CodexPool {
    return pool ??= createCodexPool({
      launch,
      createMultiplexer: createCodexMultiplexer,
      maxIdleProcesses: maxIdle,
      maxEmptyProcesses: maxEmpty,
    })
  }

  // FishAgent and FishWait run in the host. A broken CLI cannot report the
  // outcome of a native job, but must not cancel host-owned siblings.
  function hostOwned(entry: ExecutorEntry): boolean {
    for (const raw of entry.transport.background) {
      const group = entry.backgroundGroups.get(raw)
      if (!group || group.stopping || group.lost) return false
      for (const item of group.items.values()) if (item.native) return false
    }
    return true
  }

  const reserved = (entry: ExecutorEntry): boolean => Boolean(entry.wakePending) || entry.transport.background.size > 0

  function releaseForProcess(proc: PoolProcess, reason: DisconnectReason): void {
    for (const [id, state] of [...idle]) {
      if (state.process !== proc) continue
      if (reserved(state) && (reason === 'stale' || hostOwned(state))) continue
      release(id)
    }
  }

  function take(threadId: string | undefined): ExecutorEntry | undefined {
    if (threadId === undefined) return
    const entry = idle.get(threadId)
    if (entry) {
      idle.delete(threadId)
      entry.wakePending = false
      clearTimeout(entry.timer)
      if (entry.retire) entry.cli.child.stdin?.off('error', entry.retire)
    }
    return entry
  }

  function closeEntry(entry: ExecutorEntry): Promise<PromiseSettledResult<unknown>[]> {
    entry.transport.disconnect()
    entry.wait?.close()
    entry.issue?.close()
    entry.panel?.close()
    entry.memory?.close()
    return Promise.allSettled([entry.agent?.close(), entry.cli.close()])
  }

  function release(threadId: string): Promise<PromiseSettledResult<unknown>[]> | undefined {
    const entry = take(threadId)
    if (!entry) return
    const stop = closeEntry(entry)
    stopping.add(stop)
    const done = (): void => { stopping.delete(stop) }
    stop.then(done, done)
    return stop
  }

  function disconnected(entry: ExecutorEntry): boolean {
    return Boolean(entry.process?.dead || entry.process?.draining) ||
      Boolean(entry.transport.disconnected) || childDisconnected(entry.cli.child) ||
      (entry.process ? childDisconnected(entry.process.cli.child) : false)
  }

  function evictIdle(reserve = 0): void {
    if (closed) return
    const limit = Math.max(0, maxIdle - reserve)
    let evictable = 0
    for (const state of idle.values()) if (!reserved(state)) evictable++
    if (evictable <= limit) return
    for (const [id, state] of [...idle]) {
      if (evictable <= limit) break
      if (reserved(state)) continue
      evictable--
      release(id)
    }
  }

  function park(threadId: string, entry: ExecutorEntry): void {
    if (idle.has(threadId)) release(threadId)
    entry.lease?.setState('parked', entry.transport.background.size > 0)
    evictIdle(entry.transport.background.size ? 0 : 1)
    const parked = entry.transport
    const retire = (): void => {
      if (idle.get(threadId) !== entry || entry.transport !== parked) return
      if (reserved(entry) && hostOwned(entry)) {
        entry.transport.disconnected = true
        return
      }
      release(threadId)
    }
    idle.set(threadId, entry)
    entry.retire = retire
    entry.expire = () => {
      if (idle.get(threadId) !== entry || entry.transport.background.size) return
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        if (idle.get(threadId) === entry) release(threadId)
      }, DESKTOP.work.cliIdleMs).unref()
    }
    entry.expire()
    if (!parked.disconnected) {
      entry.cli.child.stdin?.once('error', retire)
      parked.park(retire)
    }
    pool?.trim()
  }

  async function run(options: TurnOptions): Promise<TurnResult> {
    const delays = DESKTOP.work.cliStartRetryDelaysMs
    const setupUntil = performance.now() + DESKTOP.work.cliStartTimeoutMs
    options = { ...options, setupUntil }
    const recovery: RecoveryState = {}
    try {
      for (let attempt = 0; ; attempt++) {
        let result = await runOnce(options, recovery)
        if ('reopen' in result && result.reopen) result = await runOnce(options, recovery)
        if ('forceExclusive' in result && result.forceExclusive) {
          options = { ...options, forceExclusive: true }
          result = await runOnce(options, recovery)
        }
        const retrySetup = 'retrySetup' in result && Boolean(result.retrySetup)
        if (!retrySetup || (options.wake && !recovery.entry) || attempt === delays.length ||
            performance.now() + delays[attempt] >= setupUntil) {
          // A failed reconnect has no prompt in flight. Keep the host bridges for
          // later results, but never read from the rejected channel again.
          const held = recovery.entry
          if (held && 'status' in result && result.status === 'failed' && held.transport.background.size && hostOwned(held)) {
            held.transport.disconnected = true
            await held.cli.close()
            if (options.threadId && !closed && !options.signal.aborted && options.canResume?.() !== false &&
                held.transport.background.size && hostOwned(held)) {
              park(options.threadId, held)
              recovery.entry = null
              return { ...result, keepHostBackground: true }
            }
          }
          return result
        }
        if ('resumeSetup' in result && result.resumeSetup) options = { ...options, sessionId: result.resumeSetup, changeModel: true }
        if (closed || options.signal.aborted) return { status: 'cancelled' }
        options.onRetry?.(attempt + 1, delays.length)
        try { await delay(delays[attempt], undefined, { signal: options.signal }) }
        catch (error) {
          if (options.signal.aborted) return { status: 'cancelled' }
          throw error
        }
      }
    } finally {
      if (recovery.entry) await closeEntry(recovery.entry)
    }
  }

  async function runOnce(options: TurnOptions, recovery: RecoveryState): Promise<TurnResult> {
    const { readIssue, forceExclusive, ...turn } = options
    const { provider, project, threadId, signal, onProcess, sessionId, changeModel } = options
    if (closed || signal.aborted) return { status: 'cancelled' }
    const cwd = project.path
    const instanceId = options.instanceId ?? provider
    const binaryIdentity = verifiedIdentity(provider, options.runtime?.binaryPath)
    const resuming = Boolean(recovery.entry)
    let entry: ExecutorEntry | null = recovery.entry ?? take(threadId) ?? null
    recovery.entry = null
    entry?.lease?.setState('active')
    let visual: { environment?: Record<string, string>; instructions?: string; onEvent?: (e: TurnEvent) => void; collect?: () => void; close?: () => void } | undefined
    let browser: { environment?: Record<string, string>; instructions?: string; close: () => void } | undefined
    let wait: WaitBridgeHandle | null | undefined
    let issue: ToolBridgeHandle | null | undefined
    let panelTool: ToolBridgeHandle | null | undefined
    let memoryTool: ToolBridgeHandle | null | undefined
    let agent: AgentBridgeHandle | null | undefined
    let reusable = false
    try {
      let mcpServers: readonly WorkMcpServerPlan[] = []
      let runtime: CliRuntime | undefined = options.runtime
      let codexOverrides: ((rt: CliRuntime | undefined, servers: readonly WorkMcpServerPlan[]) => CliRuntime) | null = null
      if (!options.subagent && mcpFile && enabled(workMcp)) {
        const { workMcpPlan, withMcpOverrides } = await import('./mcp.ts')
        mcpServers = workMcpPlan(mcpFile, provider, cwd, runtime)
        codexOverrides = withMcpOverrides
      }
      if (!options.subagent && cuaFile && enabled(workCua)) {
        const { workCuaPlan } = await import('./cua.ts')
        const cuaServers = workCuaPlan(cuaFile, provider, cwd, runtime)
        if (cuaServers.length) {
          mcpServers = [...mcpServers, ...cuaServers]
          if (!codexOverrides) codexOverrides = (await import('./mcp.ts')).withMcpOverrides
        }
      }
      if (provider === 'codex' && mcpServers.length && codexOverrides) {
        runtime = codexOverrides(runtime, mcpServers)
      }
      if (options.subagent) runtime = { ...runtime, subagent: true }
      const candidateScope = sharedCodex && provider === 'codex' && !options.subagent
        ? codexScope({ instanceId, provider, cwd, project, binaryIdentity, mcpServers, runtime })
        : null
      const baseIdentity: readonly unknown[] = [provider, binaryIdentity, options.instanceId, options.runtime?.generation, cwd, project.device, project.inode,
        mcpServers, Boolean(options.subagent), candidateScope?.key ?? null]
      const identityMatches = Boolean(entry) && isDeepStrictEqual(baseIdentity, entry!.baseIdentity) &&
        (entry!.shared ? resuming || !forceExclusive : (entry!.exclusiveFallback || !candidateScope))
      const sameSession = Boolean(identityMatches && sessionId && entry!.sessionId === sessionId && !changeModel &&
        (!options.wake || entry!.model === options.model))
      // A user can type "continue" before the next background result arrives.
      // A disconnected parent must not take its remaining host jobs down then.
      const canResume = Boolean(sameSession && !options.subagent && entry && hostOwned(entry) &&
        (options.wake || (provider === 'codex' && entry.transport.background.size > 0 &&
          entry.model === options.model && (resuming || disconnected(entry)))))
      function retryWake(reason: string): TurnResult {
        recovery.entry = entry
        channel('chonkyfish.work.cli').publish({ provider, action: 'wake-retry', reason })
        if (entry?.shared && reason === 'tool-environment') return { reopen: true }
        return { status: 'failed', retrySetup: true, error: '无法重新连接原会话，未发送本轮消息。' }
      }
      if ((options.wake && entry && !sameSession) || (resuming && (!canResume || options.canResume?.() === false))) {
        return { status: 'failed', error: '原会话、连接或工作区已变化，未发送本轮消息。' }
      }
      if (entry && !resuming && (!sameSession || disconnected(entry))) {
        if (canResume) return retryWake(entry.process?.draining && !entry.process.dead ? 'draining' : 'disconnected')
        await closeEntry(entry)
        entry = null
      }
      // Replace the virtual channel, not the writer. A second app-server can
      // still be locked out after thread/unsubscribe has acknowledged success.
      if (resuming && entry) {
        await entry.cli.close()
        entry.issue?.close()
        entry.panel?.close()
        entry.memory?.close()
        entry.issue = entry.panel = entry.memory = null
        if (closed || signal.aborted) return { status: 'cancelled' }
      }
      const scope = forceExclusive || (resuming && entry && (!entry.shared || entry.process?.dead || entry.process?.draining))
        ? null : candidateScope
      let useShared = Boolean(scope) && !entry?.exclusiveFallback
      const previous = resuming ? undefined : entry?.environment
      if (!options.subagent && enabled(workVisual)) {
        const { createVisualSession } = await import('./visuals.ts')
        visual = createVisualSession(process.env.CHONKYFISH_WORK_VISUAL, options.onEvent, signal, previous?.CHONKYFISH_VISUAL_DIR)
      }
      if (!options.subagent && broker && !turn.browserTool && enabled(workAutomation)) {
        const { createBrowserSession } = await import('./browser.ts')
        const socket = previous?.CHONKYFISH_BROWSER_SOCKET
        browser = await createBrowserSession(process.env.CHONKYFISH_WORK_BROWSER, broker, options, process.platform === 'win32' ? undefined : socket && dirname(socket))
      }
      if (!options.subagent && options.background && process.env.CHONKYFISH_WORK_WAIT) {
        const { waitBridge } = await import('./wait-bridge.ts')
        wait = entry?.wait ?? await waitBridge(process.env.CHONKYFISH_WORK_WAIT,
          executorOptions.clock ? { clock: executorOptions.clock } : undefined).catch(() => undefined)
      }
      const agentPath = !options.wake && options.background && !options.subagent && options.agentContext && process.env.CHONKYFISH_WORK_AGENT
      const environment: Record<string, string> = { ...visual?.environment, ...browser?.environment, ...wait?.environment,
        ...(!options.subagent && threadId && enabled(workDetails) && { CHONKYFISH_WORK_THREAD: threadId }) }
      // Match the full tool environment before reusing a live connection.
      const matchesPrevious = (extra?: Record<string, string>): boolean => isDeepStrictEqual({
        ...environment, ...entry?.agent?.environment, ...entry?.memory?.environment, ...extra,
      }, previous)
      const panelPath = !options.subagent && enabled(workDetails) && options.panelCommand && process.env.CHONKYFISH_WORK_PANEL
      const keepPanel = Boolean(panelPath && entry?.panel && previous?.CHONKYFISH_PANEL === panelPath && !disconnected(entry))
      if (keepPanel && entry?.panel) Object.assign(environment, entry.panel.environment)
      const memoryPath = !options.subagent && enabled(workMemories) && process.env.CHONKYFISH_WORK_MEMORY
      // Install an authorized bridge at launch, even when this turn has memory paused.
      // A newly granted plugin can only add its socket when the original CLI is free.
      const keepMemory = Boolean(memoryPath && previous?.CHONKYFISH_MEMORY === memoryPath)
      const addMemory = Boolean(memoryPath && !keepMemory && !options.wake && !entry?.transport.background.size)
      const mustReplaceEntry = Boolean((agentPath && !entry?.agent) || (panelPath && !keepPanel) || addMemory)
      if (!options.subagent && typeof readIssue === 'function' && enabled(workIssues) && process.env.CHONKYFISH_WORK_ISSUE) {
        const tool = process.env.CHONKYFISH_WORK_ISSUE
        const { issueBridge } = await import('./issue-bridge.ts')
        // A replacement CLI gets a new socket even when its thread is unchanged.
        issue = !mustReplaceEntry && entry?.issue && previous?.CHONKYFISH_ISSUE === tool && !disconnected(entry) &&
          matchesPrevious(entry.issue.environment)
          ? entry.issue : await issueBridge(tool)
        Object.assign(environment, issue?.environment)
      }
      if (entry && !resuming && (mustReplaceEntry || disconnected(entry) || !matchesPrevious())) {
        if (canResume) return retryWake(disconnected(entry) ? 'disconnected' : 'tool-environment')
        if (wait === entry.wait) entry.wait = null
        await closeEntry(entry)
        entry = null
      }
      if (closed || signal.aborted) return { status: 'cancelled' }
      if (!entry && options.wake) {
        return {
          status: 'failed',
          error: options.monitorWake
            ? '原执行器连接已关闭，本次后台巡检未自动续跑。'
            : '原执行器连接已关闭，无法核实原会话，未发送后台结果。',
        }
      }
      agent = entry?.agent
      if (!agent && agentPath && options.agentContext) {
        const agentContext = options.agentContext
        const agentRunner = agentContext.runner
        const requireRunnerFn = <T>(fn: T | undefined, name: string): T => {
          if (typeof fn !== 'function') throw new TypeError(`runner.${name} is not a function`)
          return fn
        }
        agent = createAgentBridge({
          ...agentContext,
          runner: {
            background: () => requireRunnerFn(agentRunner.background, 'background').call(agentRunner),
            agentEnabled: driver => requireRunnerFn(agentRunner.agentEnabled, 'agentEnabled').call(agentRunner, driver),
            status: id => requireRunnerFn(agentRunner.status, 'status').call(agentRunner, id),
            registerAgentStop: (id, stop) => requireRunnerFn(agentRunner.registerAgentStop, 'registerAgentStop').call(agentRunner, id, stop),
          },
          agentPath,
          execute: async rawChild => {
            const childTurn = toSubagentTurnOptions(rawChild, requireRunnerFn(agentRunner.runtime, 'runtime'))
            if (!childTurn) return { status: 'failed', error: '子任务参数无效。' }
            const outcome = await run(childTurn)
            return 'status' in outcome
              ? { status: outcome.status, error: 'error' in outcome ? outcome.error : undefined }
              : { status: 'failed', error: '子 CLI 执行失败。' }
          },
        })
        Object.assign(environment, agent.environment)
      }
      if (panelPath) {
        panelTool = entry?.panel || await (await import('./details/panel-bridge.ts')).panelBridge(panelPath)
        Object.assign(environment, panelTool?.environment)
      }
      if (memoryPath && (!entry || resuming)) {
        memoryTool = await memoryBridge(memoryPath)
        Object.assign(environment, memoryTool?.environment)
      } else if (keepMemory) memoryTool = entry?.memory
      let threadConfig: Record<string, string> | null = null
      if (useShared) {
        const fullEnvironment = { ...entry?.agent?.environment, ...entry?.memory?.environment, ...environment }
        const candidate = codexThreadConfig(fullEnvironment, runtime)
        if (candidate === null || !isPlainRecord(candidate)) {
          useShared = false
          if (entry?.shared && !resuming) {
            if (entry.lease?.isSolo()) entry.lease.invalidate()
            if (wait === entry.wait) entry.wait = null
            await closeEntry(entry)
            entry = null
            return { forceExclusive: true }
          }
        } else {
          threadConfig = candidate
        }
      }
      const reused = Boolean(entry) && !resuming
      if (!reused) {
        if (resuming) Object.assign(environment, agent?.environment)
        if (provider === 'codex' && sessionId && !options.subagent) {
          const handoff = pool?.prepareResume(instanceId, sessionId, useShared && scope ? scope.key : null)
          if (handoff) await handoff
          if (closed || signal.aborted) return { status: 'cancelled' }
        }
        let cli: CliHandle
        let lease: PoolLease | undefined
        try {
          if (useShared && scope) lease = ensurePool().acquire({ ...scope, provider, cwd, runtime, onDisconnect: releaseForProcess })
          cli = lease?.cli ?? launch(provider, cwd, signal, environment, runtime)
        } catch (error) {
          if (!resuming) throw error
          if (signal.aborted) return { status: 'cancelled' }
          const code = (error as { code?: unknown } | null)?.code
          if (typeof code === 'string' && ['EAGAIN', 'EMFILE', 'ENFILE'].includes(code)) return retryWake('launch')
          return { status: 'failed', error: '无法验证或启动原执行器，未发送后台结果。' }
        }
        if (!hasRpcStdio(cli.child)) {
          await cli.close()
          if (resuming) return retryWake('launch')
          return { status: 'failed', error: '无法启动本机执行器。' }
        }
        const rpcChild = cli.child
        const transport = new SessionTransport(rpcChild, provider)
        if (resuming && entry) {
          transport.background = entry.transport.background
          entry.transport.background = new Set()
        }
        const fields = {
          cli, rpcChild, transport, lease, process: lease?.process, shared: Boolean(lease), exclusiveFallback: !lease && Boolean(candidateScope),
          baseIdentity, instanceId, agent, environment, wait, issue, panel: panelTool, memory: memoryTool,
        }
        entry = entry ? Object.assign(entry, fields) : { ...fields, backgroundGroups: new Map<object, BackgroundGroup>(), memoryFingerprint: null }
      }
      const activeEntry = entry!
      const { cli, rpcChild, transport } = activeEntry
      const pid = cli.child.pid || activeEntry.process?.cli.child.pid
      if (!pid && resuming) return retryWake('launch')
      if (!pid) return { status: 'failed', error: '无法启动本机执行器。' }
      const processReused = reused || Boolean(activeEntry.lease?.reused)
      onProcess(pid)
      channel('chonkyfish.work.cli').publish({
        provider,
        pid,
        action: processReused ? 'reuse' : 'launch',
        ...(activeEntry.shared && { shared: true, threadReused: reused }),
      })
      const emit = visual?.onEvent ?? options.onEvent
      agent?.bind?.(options, options.background)
      const agentInstructions = agent?.instructions?.()
      issue?.bind({ readIssue, signal })
      panelTool?.bind({ threadId, projectId: options.agentContext?.projectId ?? project.id, turnId: options.turnId, signal }, options.panelCommand)
      const allowMemory = Boolean(memoryTool && typeof options.memoryCommand === 'function')
      if (allowMemory) memoryTool?.bind({ threadId, projectId: options.agentContext?.projectId ?? project.id, turnId: options.turnId, signal }, options.memoryCommand)
      const syncMemory = !options.subagent && !isNativeCommand(turn.text) && (allowMemory || Boolean(options.resident))
      const memoryGuide = allowMemory ? shellInstructions(memoryInstructions) : ''
      function baseline() {
        const summary = options.resident?.()
        if (options.resident && !summary) return
        const residentText = summary?.text ?? ''
        return {
          memoryInstructions: [memoryGuide, residentText].filter(Boolean).join('\n\n'),
          memoryGuide, residentText, fingerprint: summary?.fingerprint ?? '',
          omittedCount: summary?.omittedCount ?? 0,
        }
      }
      // Read after CLI setup. Memory may have been paused while the provider connected.
      const fresh = !turn.sessionId && !transport.session
      function prepareMemory() {
        const snapshot = baseline()
        if (!snapshot) return {}
        const previousFp = activeEntry.memoryFingerprint
        activeEntry.memoryFingerprint = snapshot.fingerprint
        if (fresh || previousFp == null) return { ...snapshot, injectMemory: true }
        if (previousFp === snapshot.fingerprint) return {}
        return {
          memoryUpdate: snapshot.residentText || (snapshot.omittedCount > 0
            ? '当前话题无匹配的常驻记忆，请忽略此前注入的主题条目。'
            : '常驻记忆已清空，请忽略此前的常驻记忆。'),
        }
      }
      const result: TurnResult = await runTurn({
        ...turn,
        sessionId: turn.sessionId ?? undefined,
        runtime: toRuntimeInfo(turn.runtime),
        mcpServers,
        child: rpcChild,
        transport,
        cwd,
        issueTool: Boolean(issue),
        waitInstructions: wait?.instructions,
        ...(threadConfig && { codexThreadConfig: threadConfig }),
        attachments: !options.subagent && enabled(workAttachments), visualInstructions: visual?.instructions,
        ...(!options.subagent && { workbenchInstructions: workbenchInstructions({ cwd }) }),
        ...(agentInstructions && { agentInstructions }),
        ...(syncMemory && { prepareMemory, restoreMemory: baseline }),
        ...(panelTool && { panelInstructions: shellInstructions(panelInstructions) }),
        browserInstructions: browser?.instructions ?? turn.browserTool?.instructions,
        onEvent(event) {
          if (resuming && event.type === 'session' && (closed || options.canResume?.() === false)) {
            throw new Error('原会话已失效。')
          }
          if (event.type === 'session' && typeof event.sessionId === 'string') activeEntry.lease?.rememberSession(event.sessionId)
          emit(event)
          if (event.type === 'session' && options.background) {
            wait?.bind({ ...options, background: options.background }, [...activeEntry.backgroundGroups.values()])
          }
        },
      })
      const resultRetrySetup = 'retrySetup' in result && Boolean(result.retrySetup)
      const resultForceExclusive = 'forceExclusive' in result && Boolean(result.forceExclusive)
      if ((resultRetrySetup || resultForceExclusive) && activeEntry.lease?.isSolo()) {
        await activeEntry.lease?.invalidate()
      }
      if (canResume && (resultForceExclusive || ('status' in result && result.status === 'failed' && !result.sessionId && !transport.session))) {
        recovery.entry = activeEntry
      }
      if (resultRetrySetup && canResume) return retryWake('handshake')
      if ('status' in result && result.status === 'completed') {
        if (result.compacted) activeEntry.memoryFingerprint = result.memoryFingerprint
        visual?.collect?.()
        reusable = Boolean(threadId) && Boolean(transport.session)
        activeEntry.sessionId = transport.session?.sessionId
        activeEntry.model = options.model
        const group = options.background
        const parkedThreadId = threadId
        if (group?.active && reusable && parkedThreadId && !signal.aborted) {
          group.detach()
          transport.background.add(group)
          activeEntry.backgroundGroups.set(group, group)
          const prevDispose = group.dispose
          let disposed = false
          group.dispose = () => {
            if (disposed) return
            disposed = true
            prevDispose?.()
            if (group.wakePending && idle.get(parkedThreadId) === activeEntry) activeEntry.wakePending = true
            activeEntry.transport.background.delete(group)
            activeEntry.backgroundGroups.delete(group)
            const hasBg = activeEntry.transport.background.size > 0
            if (idle.get(parkedThreadId) === activeEntry) {
              activeEntry.lease?.setState('parked', hasBg)
              if (!hasBg && !activeEntry.wakePending && disconnected(activeEntry)) {
                release(parkedThreadId)
                return
              }
              if (!hasBg) {
                idle.delete(parkedThreadId)
                idle.set(parkedThreadId, activeEntry)
              }
            } else {
              activeEntry.lease?.setBackground(hasBg)
            }
            activeEntry.expire?.()
            evictIdle()
            pool?.trim()
          }
        }
      } else if (options.monitorWake && 'status' in result && result.status === 'failed' && result.protocolTurnEnded && !disconnected(activeEntry)) {
        reusable = Boolean(threadId) && Boolean(transport.session)
      }
      return result
    } catch {
      if (entry) return { status: 'unknown', error: '执行器意外中断，本轮结果未知。' }
      return signal.aborted ? { status: 'cancelled' } : { status: 'failed', error: '无法验证或启动本机执行器。' }
    } finally {
      issue?.bind(null)
      panelTool?.bind(null)
      memoryTool?.bind(null)
      agent?.bind?.(null)
      if (agent && entry?.agent !== agent) await agent.close()
      if (issue && entry?.issue !== issue) issue.close()
      if (memoryTool && entry?.memory !== memoryTool) memoryTool.close()
      if (panelTool && entry?.panel !== panelTool) panelTool.close()
      wait?.bind?.(null)
      if (wait && entry?.wait !== wait) wait.close()
      browser?.close()
      visual?.close?.()
      const canPark = reusable && !closed && !signal.aborted && Boolean(entry) && Boolean(threadId) &&
        (!entry!.process?.draining || (entry!.transport.background.size > 0 && (!entry!.process.dead || hostOwned(entry!))))
      if (canPark && entry && threadId) park(threadId, entry)
      else if (entry && recovery.entry !== entry) await closeEntry(entry)
    }
  }

  function releaseInstance(instanceId: string): Promise<PromiseSettledResult<unknown>[]> | undefined {
    for (const [threadId, entry] of [...idle]) {
      if (entry.instanceId === instanceId) release(threadId)
    }
    if (!pool) return
    const stop = pool.releaseInstance(instanceId)
    stopping.add(stop)
    const done = (): void => { stopping.delete(stop) }
    stop.then(done, done)
    return stop
  }

  return { run, release, releaseInstance, codexStats: () => pool?.stats() ?? null, async close() {
    closed = true
    for (const id of [...idle.keys()]) release(id)
    const poolStop = pool?.close()
    await Promise.allSettled([...stopping, poolStop])
  } }
}
