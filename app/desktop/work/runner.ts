import { DESKTOP } from '../../../core/contracts/spec.ts'
import { branchModel, type BranchModelCandidate } from './algorithms/branch-name.ts'
import { hasRpcStdio, launchCli } from './cli.ts'
import type {
  AgentHistoryOptions,
  BranchNameRequest,
  GenerateTextOptions,
  PluginEnabled,
  ProviderDriver,
  RunnerEntryConfig,
  RunnerRegistry,
  TurnOptions,
  TurnResult,
  UsageConfigItem,
} from './executor-types.ts'
import { providers, workNotice, workUsage, workBackground } from './manifest.ts'
import { providerRuntime } from './provider-runtime.ts'
import { Connection } from './protocol/rpc.ts'
import { createTurnExecutor } from './turn-executor.ts'
import type { UsageQueryInput, usageService } from './usage/service.ts'

type UsageServiceHandle = ReturnType<typeof usageService>

export function workRunner(
  directory: string,
  enabled: PluginEnabled,
  broker?: unknown,
  mcpFile?: string,
  cuaFile?: string,
) {
  let usage: UsageServiceHandle | undefined
  async function usagePlugin(): Promise<UsageServiceHandle> {
    const { usageService } = await import('./usage/service.ts')
    if (shutdown.signal.aborted || !enabled(workUsage)) throw new Error()
    return usage ??= usageService(directory)
  }
  const catalog = providerRuntime(directory, enabled)
  const turns = createTurnExecutor(enabled, broker, launchCli, mcpFile, cuaFile)
  const history = new Map<string | undefined, Promise<unknown[] | null>>()
  const agentStops = new Map<string, Set<() => void>>()
  function stopAgents(id: string): void {
    for (const stop of [...(agentStops.get(id) ?? [])]) stop()
    agentStops.delete(id)
  }
  const shutdown = new AbortController()
  let registry: RunnerRegistry | undefined
  // Like T3's provider snapshots, prepare opted-in limits as soon as the
  // work host is available. This never requests models or starts a turn.
  async function prime(config: RunnerEntryConfig): Promise<void> {
    if (!config.usageAccess || !config.enabled || !enabled(workUsage)) return
    const service = await usagePlugin()
    const { id } = config
    if (!await catalog.readyForUsage(id) || shutdown.signal.aborted ||
        registry?.entries.get(id) !== config || !enabled(workUsage) || !enabled(providers[config.driver])) return
    await service.query({ mode: 'limits', days: DESKTOP.work.usage.periods[0] },
      [{ ...config, available: true, plugin: true }], catalog.runtime)
  }

  async function recover(options: AgentHistoryOptions): Promise<unknown[] | null> {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(DESKTOP.work.agentHistoryTimeoutMs)])
    let cli: ReturnType<typeof launchCli> | undefined
    try {
      if (options.provider === 'agy') {
        const { readAgyAgentHistory } = await import('./protocol/agy-history.ts')
        // History never needs to spawn in the project directory (which may be a cleaned worktree).
        cli = launchCli('agy', '/', signal, undefined, catalog.runtime(options.instanceId || 'agy'))
        if (!hasRpcStdio(cli.child)) return null
        const result = await new Connection({ ...options, child: cli.child, signal, provider: 'agy' }).run(readAgyAgentHistory)
        return result.status === 'completed' && 'agents' in result ? result.agents : null
      }
      const { readAgentHistory } = await import('./protocol/codex-history.ts')
      // History never needs to load a project's hooks or resume a thread.
      cli = launchCli('codex', '/', signal, undefined, catalog.runtime(options.instanceId || 'codex'))
      if (!hasRpcStdio(cli.child)) return null
      const result = await new Connection({ ...options, child: cli.child, signal, provider: 'codex' }).run(readAgentHistory)
      return result.status === 'completed' && 'agents' in result ? result.agents : null
    } finally { await cli?.close() }
  }

  async function queryUsage(input: UsageQueryInput, configs: UsageConfigItem[]): Promise<unknown> {
    const service = await usagePlugin()
    if (input.mode === 'limits') {
      // A panel opened during startup joins verification and the in-flight
      // quota read. Never leave a transient "checking" message as a result.
      for (const c of configs) {
        if (!c.plugin || !c.usageAccess || !c.checking || (input.instance && input.instance !== c.id)) continue
        c.available = await catalog.readyForUsage(c.id)
        if (!enabled(workUsage) || !registry?.entries.get(c.id)?.usageAccess || !enabled(providers[c.driver])) throw new Error()
        if (!c.available) c.reason = '未找到可用的本机 CLI。'
      }
    }
    return service.query(input, configs, catalog.runtime)
  }

  return {
    ...catalog,
    status(id: string) {
      const status = catalog.status(id) as Record<string, unknown>
      if (usage && status.usageEnabled && status.plugin && registry?.entries.get(id)?.usageAccess) {
        status.quota = usage.usedPercent(id)
      }
      return status
    },
    get usage() { return enabled(workUsage) ? queryUsage : null },
    configure(value: RunnerRegistry): void {
      registry = value
      catalog.configure(value)
      for (const config of value.entries.values()) prime(config).catch(() => {})
    },
    reconfigure(id: string, restart: boolean): void {
      usage?.invalidate(id)
      if (restart) {
        stopAgents(id)
        turns.releaseInstance(id)
      }
      catalog.reconfigure(id, restart)
    },
    agentEnabled: (driver: ProviderDriver): boolean => Boolean(providers[driver]) && enabled(providers[driver]),
    registerAgentStop(id: string, stop: () => void): () => void {
      let stops = agentStops.get(id)
      if (!stops) agentStops.set(id, stops = new Set())
      stops.add(stop)
      return () => { stops.delete(stop); if (!stops.size) agentStops.delete(id) }
    },
    manageProvider(id: string, action: string): void {
      catalog.manageProvider(id, action)
      if (!['cancel', 'check'].includes(action)) {
        const driver = registry?.entries.get(id)?.driver
        if (driver) {
          for (const cfg of registry!.entries.values()) if (cfg.driver === driver) usage?.invalidate(cfg.id)
        }
      }
    },
    async close(): Promise<void> {
      shutdown.abort()
      for (const id of [...agentStops.keys()]) stopAgents(id)
      await Promise.allSettled([usage?.close(), turns.close(), catalog.close(), ...history.values()])
    },
    async agentThreads(options: AgentHistoryOptions): Promise<unknown[] | null> {
      const driver = options.provider === 'agy' ? 'agy' : 'codex'
      const allowed = (): boolean => !shutdown.signal.aborted && enabled(providers[driver])
      if (!allowed()) return null
      const key = driver === 'agy' ? 'agy:' + options.childSessionId : options.turnId
      if (!history.has(key)) {
        if (history.size >= DESKTOP.work.maxParallelReads) return null
        history.set(key, recover(options).finally(() => history.delete(key)))
      }
      const rows = await history.get(key)
      return allowed() ? (rows ?? null) : null
    },
    background: (): boolean => enabled(workBackground),
    notices: (): boolean => enabled(workNotice),
    async generateText({ provider, model, prompt, signal, timeoutMs, maxOutputChars, maxTokens, onStep, memory }: GenerateTextOptions) {
      const runtime = catalog.runtime(provider)
      const info = catalog.inspect(provider) as { available?: boolean; models?: readonly BranchModelCandidate[] }
      if (!info.available || signal.aborted) return
      const driver = provider.split('.')[0]
      if (driver === 'agy') {
        const { generateAgyText } = await import('./agy-text-generation.ts')
        return generateAgyText({ runtime, model, prompt, signal, maxOutputChars, maxTokens, memory })
      }
      if (driver !== 'codex') return
      const { generateCodexText } = await import('./branch-name.ts')
      return generateCodexText({ runtime, model: model ?? branchModel(info.models), prompt, signal, timeoutMs, throwOnError: true, onStep, memory })
    },
    async branchName(options: BranchNameRequest) {
      const id = options.instanceId || 'codex'
      const info = catalog.inspect(id) as { available?: boolean; models?: readonly BranchModelCandidate[] }
      if (!info.available || options.signal.aborted) return null
      const { generateBranchName } = await import('./branch-name.ts')
      return generateBranchName({ ...options, models: info.models, runtime: catalog.runtime(id) })
    },
    async run(options: TurnOptions): Promise<TurnResult> {
      const { provider } = options
      const id = options.instanceId || provider
      const info = catalog.inspect(id) as { available?: boolean; reason?: string }
      if (!info.available) return { status: 'failed', error: info.reason }
      return turns.run({ ...options, runtime: catalog.runtime(id),
        onUsage(data) {
          catalog.recordUsage(id, data)
          options.onUsage?.(data)
        },
      })
    },
    release: turns.release,
    releaseInstance(id: string): void { stopAgents(id); turns.releaseInstance(id) },
    async resetUsageCache(): Promise<void> { await usage?.resetCache() },
  }
}
