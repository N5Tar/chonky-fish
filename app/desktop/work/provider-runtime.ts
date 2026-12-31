import { homedir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { createInstallationMonitor, hasRpcStdio, launchCli, providerCommand } from './cli.ts'
import type { DriverId } from './drivers.ts'
import type { CliRuntime, PluginEnabled, RunnerEntryConfig, RunnerRegistry } from './executor-types.ts'
import { createModelCatalog, grokModels, listModels, readCodexModels, type CliModelEntry } from './models.ts'
import { Connection } from './protocol/rpc.ts'
import { authIssue, authMethods, defaults, driverOf, providerModels, type AgyAuthMethod, type ProviderConfig, type ProviderModelEntry } from './algorithms/provider-settings.ts'
import { providers, workUsage } from './manifest.ts'
import { reject } from './database.ts'

const work = DESKTOP.work
const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i
const VERSION_RE = /\b(?:v)?(\d+\.\d+\.\d+(?:-[\w.]+)?)/
const NOT_AUTH_RE = /not authenticated|not logged in/i
const PLAN_RE = /^[\w-]+$/

const extractEmail = (text: unknown): string | undefined =>
  typeof text === 'string' ? EMAIL_RE.exec(text)?.[0] : undefined

interface AccountResult {
  authenticated?: boolean
  email?: string
  plan?: string
  models?: CliModelEntry[]
  error?: string
}

interface AccountStatusRecord extends Omit<AccountResult, 'models'> {
  version?: string
  checkedAt: number
}

interface UsageCounter {
  used?: number
  size?: number
  total?: number
  primary?: number
  secondary?: number
}

interface ProviderTask {
  controller: AbortController
  operation: string
  done?: Promise<void>
}

type ProviderEntry = Omit<RunnerEntryConfig, 'generation'> & Partial<Omit<ProviderConfig, 'generation'>> & {
  readonly generation?: string | number
}

async function account(
  driver: DriverId,
  runtime: CliRuntime,
  config: ProviderEntry,
  signal: AbortSignal,
): Promise<AccountResult> {
  if (driver === 'cursor') {
    const status = JSON.parse(await providerCommand(driver, runtime, 'status', signal)) as { isAuthenticated?: unknown; email?: unknown }
    return { authenticated: status.isAuthenticated === true, email: extractEmail(status.email), plan: 'Cursor CLI' }
  }
  if (driver === 'grok') {
    const output = await providerCommand(driver, runtime, 'models', signal)
    const models = grokModels(output)
    return { authenticated: !NOT_AUTH_RE.test(output) && models.length > 0, models, plan: 'Grok CLI' }
  }
  if (driver === 'dsh') {
    const { hasDeepseekKey } = await import('./provider-credentials.ts')
    return { authenticated: hasDeepseekKey(runtime), plan: 'DeepSeek 预充值' }
  }
  if (driver === 'agy') {
    const method: AgyAuthMethod = config.authMethod ?? 'oauth-personal'
    if (method === 'gemini-api-key' || method === 'agent-platform') {
      const models = await listModels(driver, signal, runtime)
      return { models, authenticated: models.length > 0, plan: authMethods[method] }
    }
    try {
      const output = await providerCommand(driver, runtime, 'status', signal)
      return { authenticated: true, email: extractEmail(output), plan: authMethods[method] }
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return { authenticated: false }
      throw error
    }
  }
  const { initializeCodex } = await import('./protocol/codex.ts')
  const cli = launchCli(driver, '/', signal, undefined, runtime)
  try {
    if (!hasRpcStdio(cli.child)) throw new Error()
    const result = await new Connection({ provider: driver, child: cli.child, signal }).run(async rpc => {
      await initializeCodex(rpc)
      const data = await rpc.setup('account/read', { refreshToken: false }) as {
        account?: { planType?: string; email?: string; type?: string } | null
        requiresOpenaiAuth?: boolean
      }
      const acc = data.account
      const plan = acc?.planType
      const authenticated = !!acc || data.requiresOpenaiAuth === false
      const models = authenticated ? await readCodexModels(rpc).catch(() => []) : undefined
      return {
        auth: {
          models,
          authenticated,
          email: extractEmail(acc?.email),
          plan: !acc
            ? '本地配置'
            : acc.type === 'apiKey'
              ? 'API 密钥'
              : 'ChatGPT' + (plan && PLAN_RE.test(plan) ? ' ' + plan[0]!.toUpperCase() + plan.slice(1) : ''),
        },
      }
    })
    if (!('auth' in result) || !result.auth) throw new Error()
    return result.auth
  } finally { await cli.close() }
}

const binaryPathOf = (c: ProviderEntry): string => {
  const path = c.binaryPath ?? ''
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

// Expensive checks are initiated only from Settings. No identity, environment
// or check output is included in the high-frequency workbench snapshot.
export function providerRuntime(directory: string, enabled: PluginEnabled) {
  const monitor = createInstallationMonitor()
  const usage = new Map<string, UsageCounter>()
  const catalogs = new Map<string, ReturnType<typeof createModelCatalog>>()
  const accountStatus = new Map<string, AccountStatusRecord>()
  const tasks = new Map<string, ProviderTask>()
  let registry: RunnerRegistry = {
    entries: new Map(Object.keys(providers).map(id => [id, defaults(id)])),
    runtime: () => ({}),
  }
  let changed: (() => void) | undefined
  let interval: ReturnType<typeof setInterval> | undefined
  let closed = false

  const runtime = (id: string): CliRuntime => registry.runtime(id)
  const permitted = (id: string): boolean => {
    const entry = registry.entries.get(id)
    return !!entry && !entry.invalid && enabled(providers[driverOf(id) as DriverId])
  }
  function health(id: string) {
    if (!permitted(id)) return { available: false, reason: '请在插件中启用工作台和对应执行器，然后重启应用。', model: '' }
    const c = registry.entries.get(id)!
    return monitor.inspect(c.driver, binaryPathOf(c))
  }
  function catalog(id: string) {
    let instance = catalogs.get(id)
    if (!instance) {
      instance = createModelCatalog(health, {
        directory,
        names: [id],
        driver: driverOf,
        generation: () => {
          const gen = registry.entries.get(id)?.generation
          return typeof gen === 'string' ? gen : undefined
        },
        load: async (name, signal) => listModels(driverOf(name), signal, runtime(name)),
      })
      catalogs.set(id, instance)
    }
    return instance
  }
  function inspect(id: string) {
    const entry = registry.entries.get(id) as ProviderEntry | undefined
    if (!entry) return health(id)
    const info = catalog(id).inspect(id)
    const operation = tasks.get(id)?.operation
    const fullConfig = {
      customModels: entry.customModels ?? [],
      favorites: entry.favorites ?? [],
      modelOrder: entry.modelOrder ?? [],
      labels: entry.labels ?? {},
      hidden: entry.hidden ?? [],
    }
    return {
      ...info,
      models: providerModels(fullConfig, info.models as readonly ProviderModelEntry[]),
      ...(operation && operation !== 'check' && { available: false, reason: '正在更新 CLI 或登录状态。' }),
    }
  }
  function refreshModels(notify?: (() => void) | null, onlyMissing = false): void {
    for (const [id, c] of registry.entries) {
      if (c.enabled || registry.inUse?.(id)) catalog(id).refreshModels(notify, onlyMissing)
    }
  }
  function status(id: string) {
    const info = health(id)
    const plugin = permitted(id)
    const entry = registry.entries.get(id) as ProviderEntry | undefined
    const issue = plugin && entry ? authIssue({
      authMethod: entry.authMethod ?? 'oauth-personal',
      hasKey: entry.hasKey,
      gcpProject: entry.gcpProject ?? '',
      gcpLocation: entry.gcpLocation ?? '',
    }) : ''
    const usageEnabled = enabled(workUsage)
    const showUsage = usageEnabled && plugin && !!entry?.usageAccess
    return {
      ...(plugin && accountStatus.get(id)),
      usageEnabled,
      ...(showUsage && { usage: usage.get(id) }),
      operation: tasks.get(id)?.operation,
      plugin,
      checking: info.checking,
      reason: issue || info.reason,
      available: info.available,
    }
  }
  function manageProvider(id: string, operation: string): void {
    if (operation === 'cancel') { tasks.get(id)?.controller.abort(); return }
    if (closed || !permitted(id)) reject('请先启用对应的执行器插件。')
    const config = registry.entries.get(id) as ProviderEntry
    const issue = authIssue({
      authMethod: config.authMethod ?? 'oauth-personal',
      hasKey: config.hasKey,
      gcpProject: config.gcpProject ?? '',
      gcpLocation: config.gcpLocation ?? '',
    })
    if (issue) {
      if (operation === 'check') return
      reject(issue)
    }
    const driver = driverOf(id) as DriverId
    if (tasks.has(id)) reject('请等待当前操作完成。')
    const finish = (operation === 'login' || operation === 'logout') ? registry.beginAccountChange?.(id) : undefined
    const controller = new AbortController()
    const task: ProviderTask = { controller, operation }
    tasks.set(id, task)
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(operation === 'check' ? work.setupTimeoutMs : work.providerSettings.authMs),
    ])
    task.done = (async () => {
      const current = registry.entries.get(id) as ProviderEntry
      const options = runtime(id)
      if (!await monitor.ready(driver, options.binaryPath) || !permitted(id)) throw new Error()
      signal.throwIfAborted()
      if (operation !== 'check') {
        await providerCommand(driver, options, operation, signal)
        monitor.retryHealth()
        // Sibling instances can share the same login or binary. Never leave
        // an old identity on screen after a successful change.
        for (const [other, entry] of registry.entries) {
          if (entry.driver !== driver) continue
          usage.delete(other)
          accountStatus.delete(other)
        }
      }
      const raw = await providerCommand(driver, options, 'version', signal)
      const version = VERSION_RE.exec(raw)?.[1]
      const { models, ...auth } = await account(driver, options, current, signal)
        .catch((): AccountResult => ({ error: '无法检查账号，请检查登录和网络。' }))
      if (tasks.get(id) !== task || closed || controller.signal.aborted) return
      accountStatus.set(id, { version, ...auth, checkedAt: Date.now() })
      if (auth.authenticated && health(id).available) {
        // Feed the same validated cache as manual refresh, without launching
        // a second app-server just to list models.
        catalog(id).refreshModels(changed, false, [id], models ? (async () => models) : undefined)
      }
    })().catch(() => {
      if (tasks.get(id) === task && !controller.signal.aborted) {
        accountStatus.set(id, {
          checkedAt: Date.now(),
          error: operation === 'check'
            ? '无法检查 CLI，请检查可执行文件路径。'
            : '操作未完成，请检查本机 CLI 和网络后重试。',
        })
      }
    }).finally(() => {
      if (tasks.get(id) === task) tasks.delete(id)
      finish?.()
      if (!closed) changed?.()
    })
  }
  function scheduleChecks(seconds?: number): void {
    clearInterval(interval)
    if (seconds && !closed) interval = setInterval(checkProviders, seconds * 1000).unref()
  }
  function checkProviders(): void {
    monitor.retryHealth()
    for (const [id, c] of registry.entries) {
      if (permitted(id) && !tasks.has(id) && (c.enabled || registry.inUse?.(id))) manageProvider(id, 'check')
    }
  }
  return {
    runtime,
    inspect,
    refreshModels,
    status,
    checkProviders,
    manageProvider,
    async readyForText(id: string): Promise<boolean> {
      if (closed || !permitted(id)) return false
      const c = registry.entries.get(id) as ProviderEntry
      return monitor.ready(c.driver, binaryPathOf(c))
    },
    async readyForUsage(id: string): Promise<boolean> {
      if (!permitted(id)) return false
      const driver = driverOf(id)
      return driver === 'dsh' || driver === 'cursor' || monitor.ready(driver, runtime(id).binaryPath)
    },
    scheduleChecks,
    configure(value: RunnerRegistry): void {
      registry = value
      scheduleChecks(value.refreshSeconds)
    },
    recordUsage(id: string, data: Readonly<Record<string, unknown>>): void {
      if (!registry.entries.get(id)?.usageAccess || !enabled(workUsage)) return
      const last = usage.get(id) ?? {}
      for (const key of ['used', 'size', 'total', 'primary', 'secondary'] as const) {
        const val = data[key]
        if (typeof val === 'number' && Number.isFinite(val)) last[key] = val
      }
      usage.set(id, last)
    },
    reconfigure(id: string, restart: boolean): void {
      if (restart || !registry.entries.get(id)?.usageAccess) usage.delete(id)
      if (restart) {
        tasks.get(id)?.controller.abort()
        tasks.delete(id)
        accountStatus.delete(id)
        catalogs.get(id)?.close()
        catalogs.delete(id)
      }
    },
    onHealthChange(callback: () => void): void { changed = callback; monitor.onHealthChange(callback) },
    retryHealth: monitor.retryHealth,
    async close(): Promise<void> {
      closed = true
      clearInterval(interval)
      for (const task of tasks.values()) task.controller.abort()
      await Promise.allSettled([
        monitor.close(),
        ...[...catalogs.values()].map(c => c.close()),
        ...[...tasks.values()].map(t => t.done),
      ])
    },
  }
}
