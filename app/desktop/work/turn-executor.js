import { setTimeout as delay } from 'node:timers/promises'
import { channel } from 'node:diagnostics_channel'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { workAttachments, workCua, workDetails, workVisual, workAutomation, workIssues, workMcp, workMemories } from './manifest.js'
import { launchCli, verifiedIdentity } from './cli.js'
import { codexThreadConfig } from './codex-environment.js'
import { childDisconnected, codexScope, createCodexPool } from './codex-pool.js'
import { isNativeCommand } from './algorithms/composer.js'
import { runTurn } from './protocol/index.js'
import { createCodexMultiplexer } from './protocol/codex-multiplexer.js'
import { SessionTransport } from './protocol/rpc.js'
import { createAgentBridge } from './agent-bridge.js'
import { workbenchInstructions } from './workbench-instructions.js'
import { panelInstructions } from './details/panel-tool.js'
import { memoryBridge, memoryInstructions } from './memories/tool.js'
import { shellInstructions } from './tool-socket.js'

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// A CLI inherits the project's cwd and the thread's tool environment at spawn.
// Keep at most one idle thread handle per conversation. Shared Codex processes
// stay resident per compatible scope; exclusive paths remain per-thread.
export function createTurnExecutor(enabled, broker, launch = launchCli, mcpFile, cuaFile, options = {}) {
  const executorOptions = options
  const sharedCodex = executorOptions.sharedCodex ?? (launch === launchCli)
  const maxIdle = executorOptions.maxIdleProcesses ?? DESKTOP.work.maxIdleProcesses
  const maxEmpty = executorOptions.maxEmptyProcesses ?? DESKTOP.work.maxIdleProcesses
  const idle = new Map(), stopping = new Set()
  let closed = false, pool

  function ensurePool() {
    return pool ??= createCodexPool({
      launch,
      createMultiplexer: createCodexMultiplexer,
      maxIdleProcesses: maxIdle,
      maxEmptyProcesses: maxEmpty,
    })
  }

  // FishAgent and FishWait run in the host. A broken CLI cannot report the
  // outcome of a native job, but must not cancel host-owned siblings.
  function hostOwned(entry) {
    for (const group of entry.transport.background) {
      if (group.stopping || group.lost) return false
      for (const item of group.items.values()) if (item.native) return false
    }
    return true
  }

  const reserved = entry => entry.wakePending || entry.transport.background.size > 0

  function releaseForProcess(proc, reason) {
    for (const [id, state] of [...idle]) {
      if (state.process !== proc) continue
      if (reserved(state) && (reason === 'stale' || hostOwned(state))) continue
      release(id)
    }
  }

  function take(threadId) {
    const entry = idle.get(threadId)
    if (entry) {
      idle.delete(threadId)
      entry.wakePending = false
      clearTimeout(entry.timer)
      entry.cli.child.stdin.off('error', entry.retire)
    }
    return entry
  }

  function closeEntry(entry) {
    entry.transport.disconnect()
    entry.wait?.close()
    entry.issue?.close()
    entry.panel?.close()
    entry.memory?.close()
    return Promise.allSettled([entry.agent?.close(), entry.cli.close()])
  }

  function release(threadId) {
    const entry = take(threadId)
    if (!entry) return
    const stop = closeEntry(entry)
    stopping.add(stop)
    const done = () => stopping.delete(stop)
    stop.then(done, done)
    return stop
  }

  function disconnected(entry) {
    return Boolean(entry.process?.dead || entry.process?.draining) ||
      entry.transport.disconnected || childDisconnected(entry.cli.child) ||
      (entry.process ? childDisconnected(entry.process.cli.child) : false)
  }

  function evictIdle(reserve = 0) {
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

  function park(threadId, entry) {
    if (idle.has(threadId)) release(threadId)
    entry.lease?.setState('parked', entry.transport.background.size > 0)
    evictIdle(entry.transport.background.size ? 0 : 1)
    const parked = entry.transport
    const retire = () => {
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
      entry.cli.child.stdin.once('error', retire)
      parked.park(retire)
    }
    pool?.trim()
  }

  async function run(options) {
    const delays = DESKTOP.work.cliStartRetryDelaysMs
    const setupUntil = performance.now() + DESKTOP.work.cliStartTimeoutMs
    options = { ...options, setupUntil }
    const recovery = {}
    try {
      for (let attempt = 0; ; attempt++) {
        let result = await runOnce(options, recovery)
        if (result.reopen) result = await runOnce(options, recovery)
        if (result.forceExclusive) {
          options = { ...options, forceExclusive: true }
          result = await runOnce(options, recovery)
        }
        if (!result.retrySetup || (options.wake && !recovery.entry) || attempt === delays.length ||
            performance.now() + delays[attempt] >= setupUntil) {
          // A failed reconnect has no prompt in flight. Keep the host bridges for
          // later results, but never read from the rejected channel again.
          const held = recovery.entry
          if (held && result.status === 'failed' && held.transport.background.size && hostOwned(held)) {
            held.transport.disconnected = true
            await held.cli.close()
            if (!closed && !options.signal.aborted && options.canResume?.() !== false &&
                held.transport.background.size && hostOwned(held)) {
              park(options.threadId, held)
              recovery.entry = null
              return { ...result, keepHostBackground: true }
            }
          }
          return result
        }
        if (result.resumeSetup) options = { ...options, sessionId: result.resumeSetup, changeModel: true }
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

  async function runOnce(options, recovery) {
    const { readIssue, forceExclusive, ...turn } = options
    const { provider, project, threadId, signal, onProcess, sessionId, changeModel } = options
    if (closed || signal.aborted) return { status: 'cancelled' }
    const cwd = project.path
    const instanceId = options.instanceId ?? provider
    const binaryIdentity = verifiedIdentity(provider, options.runtime?.binaryPath)
    const resuming = !!recovery.entry
    let entry = recovery.entry ?? take(threadId)
    recovery.entry = null
    entry?.lease?.setState('active')
    let visual, browser, wait, issue, panelTool, memoryTool, agent, reusable = false
    try {
      let mcpServers = [], runtime = options.runtime
      let codexOverrides = null
      if (!options.subagent && mcpFile && enabled(workMcp)) {
        const { workMcpPlan, withMcpOverrides } = await import('./mcp.js')
        mcpServers = workMcpPlan(mcpFile, provider, cwd, runtime)
        codexOverrides = withMcpOverrides
      }
      if (!options.subagent && cuaFile && enabled(workCua)) {
        const { workCuaPlan } = await import('./cua.js')
        const cuaServers = workCuaPlan(cuaFile, provider, cwd, runtime)
        if (cuaServers.length) {
          mcpServers = [...mcpServers, ...cuaServers]
          if (!codexOverrides) codexOverrides = (await import('./mcp.js')).withMcpOverrides
        }
      }
      if (provider === 'codex' && mcpServers.length && codexOverrides) {
        runtime = codexOverrides(runtime, mcpServers)
      }
      if (options.subagent) runtime = { ...runtime, subagent:true }
      const candidateScope = sharedCodex && provider === 'codex' && !options.subagent
        ? codexScope({ instanceId, provider, cwd, project, binaryIdentity, mcpServers, runtime })
        : null
      const baseIdentity = [provider, binaryIdentity, options.instanceId, options.runtime?.generation, cwd, project.device, project.inode,
        mcpServers, Boolean(options.subagent), candidateScope?.key ?? null]
      const identityMatches = entry && isDeepStrictEqual(baseIdentity, entry.baseIdentity) &&
        (entry.shared ? resuming || !forceExclusive : (entry.exclusiveFallback || !candidateScope))
      const sameSession = identityMatches && sessionId && entry.sessionId === sessionId && !changeModel &&
        (!options.wake || entry.model === options.model)
      // A user can type "continue" before the next background result arrives.
      // A disconnected parent must not take its remaining host jobs down then.
      const canResume = sameSession && !options.subagent && hostOwned(entry) &&
        (options.wake || (provider === 'codex' && entry.transport.background.size > 0 &&
          entry.model === options.model && (resuming || disconnected(entry))))
      function retryWake(reason) {
        recovery.entry = entry
        channel('chonkyfish.work.cli').publish({ provider, action: 'wake-retry', reason })
        if (entry.shared && reason === 'tool-environment') return { reopen: true }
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
      if (resuming) {
        await entry.cli.close()
        entry.issue?.close()
        entry.panel?.close()
        entry.memory?.close()
        entry.issue = entry.panel = entry.memory = null
        if (closed || signal.aborted) return { status: 'cancelled' }
      }
      const scope = forceExclusive || (resuming && (!entry.shared || entry.process.dead || entry.process.draining))
        ? null : candidateScope
      let useShared = Boolean(scope) && !entry?.exclusiveFallback
      const previous = resuming ? undefined : entry?.environment
      if (!options.subagent && enabled(workVisual)) {
        const { createVisualSession } = await import('./visuals.js')
        visual = createVisualSession(process.env.CHONKYFISH_WORK_VISUAL, options.onEvent, signal, previous?.CHONKYFISH_VISUAL_DIR)
      }
      if (!options.subagent && broker && !turn.browserTool && enabled(workAutomation)) {
        const { createBrowserSession } = await import('./browser.js')
        const socket = previous?.CHONKYFISH_BROWSER_SOCKET
        browser = await createBrowserSession(process.env.CHONKYFISH_WORK_BROWSER, broker, options, process.platform === 'win32' ? undefined : socket && dirname(socket))
      }
      if (!options.subagent && options.background && process.env.CHONKYFISH_WORK_WAIT) {
        const { waitBridge } = await import('./wait-bridge.js')
        wait = entry?.wait ?? await waitBridge(process.env.CHONKYFISH_WORK_WAIT,
          executorOptions.clock ? { clock: executorOptions.clock } : undefined).catch(() => undefined)
      }
      const agentPath = !options.wake && options.background && !options.subagent && options.agentContext && process.env.CHONKYFISH_WORK_AGENT
      const environment = { ...visual?.environment, ...browser?.environment, ...wait?.environment,
        ...(!options.subagent && enabled(workDetails) && { CHONKYFISH_WORK_THREAD: threadId }) }
      // Match the full tool environment before reusing a live connection.
      const matchesPrevious = extra => isDeepStrictEqual({
        ...environment, ...entry?.agent?.environment, ...entry?.memory?.environment, ...extra,
      }, previous)
      const panelPath = !options.subagent && enabled(workDetails) && options.panelCommand && process.env.CHONKYFISH_WORK_PANEL
      const keepPanel = panelPath && entry?.panel && previous?.CHONKYFISH_PANEL === panelPath && !disconnected(entry)
      if (keepPanel) Object.assign(environment, entry.panel.environment)
      const memoryPath = !options.subagent && enabled(workMemories) && process.env.CHONKYFISH_WORK_MEMORY
      // Install an authorized bridge at launch, even when this turn has memory paused.
      // A newly granted plugin can only add its socket when the original CLI is free.
      const keepMemory = memoryPath && previous?.CHONKYFISH_MEMORY === memoryPath
      const addMemory = memoryPath && !keepMemory && !options.wake && !entry?.transport.background.size
      const mustReplaceEntry = (agentPath && !entry?.agent) || (panelPath && !keepPanel) || addMemory
      if (!options.subagent && typeof readIssue === 'function' && enabled(workIssues) && process.env.CHONKYFISH_WORK_ISSUE) {
        const tool = process.env.CHONKYFISH_WORK_ISSUE
        const { issueBridge } = await import('./issue-bridge.js')
        // A replacement CLI gets a new socket even when its thread is unchanged.
        issue = !mustReplaceEntry && entry?.issue && previous.CHONKYFISH_ISSUE === tool && !disconnected(entry) &&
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
      if (!agent && agentPath) {
        agent = createAgentBridge({ ...options.agentContext, agentPath,
          execute:child => run({ ...child, runtime:options.agentContext.runner.runtime(child.instanceId) }) })
        Object.assign(environment, agent.environment)
      }
      if (panelPath) {
        panelTool = entry?.panel || await (await import('./details/panel-bridge.js')).panelBridge(panelPath)
        Object.assign(environment, panelTool?.environment)
      }
      if (memoryPath && (!entry || resuming)) {
        memoryTool = await memoryBridge(memoryPath)
        Object.assign(environment, memoryTool?.environment)
      } else if (keepMemory) memoryTool = entry.memory
      let threadConfig = null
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
      const reused = !!entry && !resuming
      if (!reused) {
        if (resuming) Object.assign(environment, agent?.environment)
        if (provider === 'codex' && sessionId && !options.subagent) {
          const handoff = pool?.prepareResume(instanceId, sessionId, useShared ? scope.key : null)
          if (handoff) await handoff
          if (closed || signal.aborted) return { status: 'cancelled' }
        }
        let cli, lease
        try {
          if (useShared) lease = ensurePool().acquire({ ...scope, provider, cwd, runtime, onDisconnect: releaseForProcess })
          cli = lease?.cli ?? launch(provider, cwd, signal, environment, runtime)
        } catch (error) {
          if (!resuming) throw error
          if (signal.aborted) return { status: 'cancelled' }
          if (['EAGAIN', 'EMFILE', 'ENFILE'].includes(error.code)) return retryWake('launch')
          return { status: 'failed', error: '无法验证或启动原执行器，未发送后台结果。' }
        }
        const transport = new SessionTransport(cli.child, provider)
        if (resuming) {
          transport.background = entry.transport.background
          entry.transport.background = new Set()
        }
        entry = Object.assign(entry ?? { memoryFingerprint: null }, {
          cli, transport, lease, process: lease?.process, shared: !!lease, exclusiveFallback: !lease && !!candidateScope,
          baseIdentity, instanceId, agent, environment, wait, issue, panel: panelTool, memory: memoryTool,
        })
      }
      const { cli, transport } = entry
      const pid = cli.child.pid || entry.process?.cli.child.pid
      if (!pid && resuming) return retryWake('launch')
      if (!pid) return { status: 'failed', error: '无法启动本机执行器。' }
      const processReused = reused || Boolean(entry.lease?.reused)
      onProcess(pid)
      channel('chonkyfish.work.cli').publish({
        provider,
        pid,
        action: processReused ? 'reuse' : 'launch',
        ...(entry.shared && { shared: true, threadReused: reused }),
      })
      const emit = visual?.onEvent ?? options.onEvent
      agent?.bind(options, options.background)
      const agentInstructions = agent?.instructions(provider, options.model || '')
      issue?.bind({ readIssue, signal })
      panelTool?.bind({ threadId, projectId: options.agentContext?.projectId ?? project.id, turnId: options.turnId, signal }, options.panelCommand)
      const allowMemory = memoryTool && typeof options.memoryCommand === 'function'
      if (allowMemory) memoryTool.bind({ threadId, projectId: options.agentContext?.projectId ?? project.id, turnId: options.turnId, signal }, options.memoryCommand)
      const syncMemory = !options.subagent && !isNativeCommand(turn.text) && (allowMemory || options.resident)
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
        const previous = entry.memoryFingerprint
        entry.memoryFingerprint = snapshot.fingerprint
        if (fresh || previous == null) return { ...snapshot, injectMemory: true }
        if (previous === snapshot.fingerprint) return {}
        return {
          memoryUpdate: snapshot.residentText || (snapshot.omittedCount > 0
            ? '当前话题无匹配的常驻记忆，请忽略此前注入的主题条目。'
            : '常驻记忆已清空，请忽略此前的常驻记忆。'),
        }
      }
      const result = await runTurn({ ...turn, mcpServers, child: cli.child, transport, cwd, issueTool: !!issue, waitInstructions: wait?.instructions,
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
          if (event.type === 'session') entry.lease?.rememberSession(event.sessionId)
          emit(event)
          if (event.type === 'session') wait?.bind(options, transport.background)
        } })
      if ((result.retrySetup || result.forceExclusive) && entry.lease?.isSolo()) {
        await entry.lease?.invalidate()
      }
      if (canResume && (result.forceExclusive || (result.status === 'failed' && !result.sessionId && !transport.session))) {
        recovery.entry = entry
      }
      if (result.retrySetup && canResume) return retryWake('handshake')
      if (result.compacted) entry.memoryFingerprint = result.memoryFingerprint
      if (result.status === 'completed') {
        visual?.collect?.()
        reusable = !!threadId && !!transport.session
        entry.sessionId = transport.session?.sessionId
        entry.model = options.model
        const group = options.background
        if (group?.active && reusable && !signal.aborted) {
          group.detach()
          transport.background.add(group)
          const prevDispose = group.dispose
          let disposed = false
          group.dispose = () => {
            if (disposed) return
            disposed = true
            prevDispose?.()
            if (group.wakePending && idle.get(threadId) === entry) entry.wakePending = true
            entry.transport.background.delete(group)
            const hasBg = entry.transport.background.size > 0
            if (idle.get(threadId) === entry) {
              entry.lease?.setState('parked', hasBg)
              if (!hasBg && !entry.wakePending && disconnected(entry)) {
                release(threadId)
                return
              }
              if (!hasBg) {
                idle.delete(threadId)
                idle.set(threadId, entry)
              }
            } else {
              entry.lease?.setBackground(hasBg)
            }
            entry.expire?.()
            evictIdle()
            pool?.trim()
          }
        }
      } else if (options.monitorWake && result.status === 'failed' && result.protocolTurnEnded && !disconnected(entry)) {
        reusable = !!threadId && !!transport.session
      }
      return result
    } catch {
      if (entry) return { status: 'unknown', error: '执行器意外中断，本轮结果未知。' }
      return signal.aborted ? { status: 'cancelled' } : { status: 'failed', error: '无法验证或启动本机执行器。' }
    } finally {
      issue?.bind(null)
      panelTool?.bind(null)
      memoryTool?.bind(null)
      agent?.bind(null)
      if (agent && entry?.agent !== agent) await agent.close()
      if (issue && entry?.issue !== issue) issue.close()
      if (memoryTool && entry?.memory !== memoryTool) memoryTool.close()
      if (panelTool && entry?.panel !== panelTool) panelTool.close()
      wait?.bind(null)
      if (wait && entry?.wait !== wait) wait.close()
      browser?.close()
      visual?.close?.()
      const canPark = reusable && !closed && !signal.aborted &&
        (!entry.process?.draining || (entry.transport.background.size && (!entry.process.dead || hostOwned(entry))))
      if (canPark) park(threadId, entry)
      else if (entry && recovery.entry !== entry) await closeEntry(entry)
    }
  }

  function releaseInstance(instanceId) {
    for (const [threadId, entry] of [...idle]) {
      if (entry.instanceId === instanceId) release(threadId)
    }
    if (!pool) return
    const stop = pool.releaseInstance(instanceId)
    stopping.add(stop)
    const done = () => stopping.delete(stop)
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
