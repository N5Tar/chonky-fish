/** 桌面本地宿主。只管理生命周期、注册表、数据准备和原生控制管道。 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { DESKTOP, LIMITS } from '../../core/contracts/spec.ts'
import { clampToActiveWindow } from '../../core/modules/proactive/proactive.ts'
import { isLocalePreference } from '../shared/i18n/index.ts'
import { readResolvedLocale, writeLocalePreference } from '../shared/i18n/storage.ts'
import { createResources } from '../shared/resources/index.ts'
import { readJsonBody } from '../shared/http/json-body.ts'
import { createMigrationRepository } from '../shared/storage/migration/repository.ts'
import { desktopHomeRoot, desktopDataDirectory } from './host-lock.ts'
import type { PageHostContext, PageShellHooks } from './nav.ts'
import { FULL_ACCESS_NOTICE } from './pi-host.ts'
import { createDesktopRegistry, loopbackRejection, type DesktopRegistry } from './fish-runtime.ts'
import { createWorkHandoffBridge, type WorkHandoffBridge } from './chat-work.ts'
import { buildCompanionBasePrompt } from './companion/prompt.ts'
import { createWorkReportBridge, createWorkReportCoordinator, type WorkReportBridge, type WorkReportCoordinator, type WorkReportRuntimeLike } from './work-report.ts'
import { acquireDesktopLock, createPluginHost, type PluginHost, type PluginHostCatalog } from './plugin-host.ts'
import { desktopPlugins } from './modules/index.ts'
import { createScheduledWorkBridge, type ScheduledWorkReply } from './scheduled-work.ts'
import { handleScheduledTaskCommand, type ScheduledTasksManager } from './modules/scheduled-tasks.ts'
import { detectDesktopInstallation } from './modules/hello.ts'
import { installViewRouter } from './modules/desktop-services.ts'

const pluginVersion: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]+$/

interface LoggerLike {
  warn?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

interface ResolvedLocaleState {
  locale: string
  resolvedLocale: string
}

interface PreferencesState {
  preventIdleSleep: boolean
  readonly ownerAvatar?: string | null
}

export interface DesktopControlExtension {
  handle(command: Record<string, unknown>): boolean
  close(): void
}

export interface PageServerShell extends PageShellHooks {
  readonly allowRequest?: (request: IncomingMessage) => boolean
  readonly clearRunningMarker?: (path: string) => void
  readonly requirePanelSession?: boolean
  readonly maxControlBytes?: number
  readonly attach?: (catalog: MutablePluginCatalog, output: ControlOutput) => DesktopControlExtension
}

type ControlOutput = (key: string, value: unknown) => void

type MutablePluginCatalog = PluginHostCatalog & { interrupted?: boolean }

interface ChatModuleApi extends WorkReportRuntimeLike {
  readonly sessionId: string
  isRunning(): boolean
  close(): Promise<void> | void
}

interface VoiceModuleApi {
  isConversationActive(sessionId: string): boolean
}

interface AbsModuleApi {
  readonly service: {
    inspect(): { readonly clockView: { readonly rest: { readonly resting: boolean } } }
  }
}

interface ProactiveModuleApi {
  readonly service?: {
    activeSessionId?: () => string | null
  }
}

interface PreferencesModuleApi {
  get?: () => PreferencesState
}

interface ScheduleModuleApi {
  readonly host?: {
    scan(): Promise<unknown> | unknown
  }
}

export interface DesktopModules {
  chat?: ChatModuleApi
  voice?: VoiceModuleApi
  abs?: AbsModuleApi
  proactive?: ProactiveModuleApi
  preferences?: PreferencesModuleApi
  schedule?: ScheduleModuleApi
  'scheduled-tasks'?: ScheduledTasksManager
}

export interface PetAvailabilityInput {
  readonly catalog: { readonly active: readonly string[] }
  readonly modules: {
    readonly chat?: { readonly sessionId?: string; isRunning(): boolean }
    readonly voice?: { isConversationActive(sessionId: string): boolean }
    readonly abs?: { readonly service: { inspect(): { readonly clockView: { readonly rest: { readonly resting: boolean } } } } }
  }
}

interface ScheduledWorkBridgeLike {
  ready?: boolean
  receive(reply: ScheduledWorkReply | null | undefined): void
  close?(): void
}

interface PageHostHandle {
  readonly port: number
  readonly notice: string
  readonly hostContext: PageHostContext & { readonly catalog: MutablePluginCatalog }
  readonly catalog: MutablePluginCatalog
  setEnabled(input: unknown): string
  readonly preferences: PreferencesState
  locale(): ResolvedLocaleState
  readonly modules: DesktopModules
  readonly runtime: unknown
  workReport?: WorkReportCoordinator
  close(): Promise<void>
}

export interface StartPageServerOptions {
  homeRoot?: string
  sendTurn?: unknown
  port?: number
  logger?: LoggerLike
  onPreferenceChange?: (prefs: PreferencesState) => void
  onLocaleChange?: (state: ResolvedLocaleState) => void
  definitions?: typeof desktopPlugins
  shell?: PageServerShell
  episodeMemory?: unknown
  workMemory?: unknown
  scheduledWorkBridge?: ScheduledWorkBridgeLike
  workHandoffBridge?: WorkHandoffBridge
  workReportBridge?: WorkReportBridge
  getActiveSessionId?: () => string | null
  isReportQuiet?: (sessionId: string, now?: number) => boolean
  reportCoalesceMs?: number
  reportRetryDelayMs?: number
}

function isHomePage(value: unknown): value is { render(): string } {
  return isPlainRecord(value) && typeof value.render === 'function'
}

function isCloseable(value: unknown): value is { close(): Promise<void> | void } {
  return value !== null && typeof value === 'object' && 'close' in value && typeof value.close === 'function'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorStatus(error: unknown): number {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status
  }
  return 500
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || 'failed'
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message || 'failed'
  }
  return 'failed'
}

function isSameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers?.origin
  if (!origin) return true
  if (origin === 'null') return false
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

// 原生气泡只查询当前能否打扰。管道不接收任何工作状态或任务内容。
export function petAvailable({ catalog, modules }: PetAvailabilityInput, now = Date.now()): boolean {
  try {
    if (!catalog.active.includes('work.notice')) return false
    if (clampToActiveWindow(now) !== now || modules.chat?.isRunning()) return false
    if (modules.voice?.isConversationActive(modules.chat?.sessionId || DESKTOP.sessionId)) return false
    return !modules.abs?.service.inspect().clockView.rest.resting
  } catch {
    return false
  }
}

function withDesktopPaths<T extends { readonly paths: Record<string, string> }>(resources: T, desktopDir: string): T {
  const paths = { ...resources.paths, proactive: join(desktopDir, DESKTOP.files.proactive) }
  return new Proxy(resources, {
    get(target, key) {
      if (key === 'paths') return paths
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function createTransport(
  registry: DesktopRegistry,
  hostContext: PageHostContext & { readonly shell?: PageServerShell },
  localeFile: string,
  onLocaleChange?: (state: ResolvedLocaleState) => void,
) {
  const inFlight = new Set<Promise<void>>()
  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    function reply(status: number, body: Record<string, unknown>, head = false, headers: Record<string, string> = {}): void {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
      response.end(head ? undefined : JSON.stringify(body))
    }
    try {
      if (hostContext.shell?.allowRequest && !hostContext.shell.allowRequest(request)) {
        return reply(403, { ok: false, error: 'forbidden' })
      }
      const { pathname } = new URL(request.url || '/', 'http://127.0.0.1')
      if (pathname === DESKTOP.routes.locale) {
        if (request.method === 'GET' || request.method === 'HEAD') {
          return reply(200, { ok: true, ...readResolvedLocale(localeFile) }, request.method === 'HEAD')
        }
        if (request.method !== 'PUT' && request.method !== 'POST') {
          return reply(405, { ok: false, error: 'method-not-allowed' }, false, { allow: 'GET, HEAD, PUT, POST' })
        }
        if (loopbackRejection(request) || !isSameOrigin(request)) {
          return reply(403, { ok: false, error: 'forbidden' })
        }
        let payload: unknown
        try {
          payload = await readJsonBody(request, LIMITS.jsonBodyBytes, { onLimit: 'stop' })
        } catch (error: unknown) {
          const tooLarge = errorStatus(error) === 413
          return reply(
            tooLarge ? 413 : 400,
            { ok: false, error: tooLarge ? 'body-too-large' : 'invalid-json' },
            false,
            tooLarge ? { connection: 'close' } : {},
          )
        }
        if (!isPlainRecord(payload) || !isLocalePreference(payload.locale)) {
          return reply(400, { ok: false, error: 'invalid-locale' })
        }
        writeLocalePreference(localeFile, payload.locale)
        const next: ResolvedLocaleState = readResolvedLocale(localeFile)
        try { onLocaleChange?.(next) } catch { /* best effort */ }
        return reply(200, { ok: true, ...next })
      }
      const handler = registry.routes.match(pathname)
      if (!handler) return reply(404, { ok: false, error: 'not-found' })
      await handler(request, response)
    } catch (error: unknown) {
      if (!response.headersSent) reply(errorStatus(error), { ok: false, error: errorMessage(error) })
      else response.destroy()
    }
  }
  const server = createServer((request, response) => {
    const task = dispatch(request, response)
    inFlight.add(task)
    task.finally(() => inFlight.delete(task))
  })
  return {
    server,
    async close(): Promise<void> {
      if (server.listening) {
        await new Promise<void>(done => {
          server.close(() => done())
          server.closeAllConnections()
        })
      }
      await Promise.allSettled(inFlight)
    },
  }
}

function pluginEnabled(catalog: MutablePluginCatalog, id: string): boolean {
  return catalog.active.includes(id) && catalog.plugins.find(plugin => plugin.id === id)?.enabled === true
}

function handoffEnabled(host: PageHostHandle | undefined): boolean {
  if (!host) return false
  return (
    pluginEnabled(host.catalog, DESKTOP.work.companion.pluginId) &&
    host.catalog.active.includes('work.workspace') &&
    host.catalog.active.includes('companion.chat')
  )
}

function reportEnabled(host: PageHostHandle | undefined): boolean {
  return Boolean(host && handoffEnabled(host) && pluginEnabled(host.catalog, DESKTOP.work.companion.reportPluginId))
}

export async function startPageServer({
  homeRoot,
  sendTurn,
  port = 0,
  logger = console,
  onPreferenceChange,
  onLocaleChange,
  definitions = desktopPlugins,
  shell,
  episodeMemory,
  workMemory,
  scheduledWorkBridge,
  workHandoffBridge,
  workReportBridge,
  getActiveSessionId,
  isReportQuiet,
  reportCoalesceMs,
  reportRetryDelayMs,
}: StartPageServerOptions = {}): Promise<PageHostHandle> {
  const root = desktopHomeRoot({ homeRoot })
  const desktopDir = desktopDataDirectory({ homeRoot: root })
  const localeFile = join(desktopDir, DESKTOP.files.locale)
  const release = acquireDesktopLock(desktopDir)
  const running = join(desktopDir, DESKTOP.files.running)
  const registry: DesktopRegistry = createDesktopRegistry({ logger, notice: shell?.notice || FULL_ACCESS_NOTICE })
  const { promise: ready, resolve: resume } = Promise.withResolvers<void>()
  let plugins: PluginHost | undefined
  let transport: ReturnType<typeof createTransport> | undefined
  let workReport: WorkReportCoordinator | undefined
  let closing: Promise<void> | undefined
  function close(): Promise<void> {
    return closing ??= (async () => {
      resume()
      try {
        workReport?.close()
        plugins?.beginDrain()
        try {
          const chat = plugins?.active.get('companion.chat')
          await Promise.all([transport?.close(), isCloseable(chat) ? chat.close() : undefined])
        } finally {
          await plugins?.close()
          await registry.close()
        }
        if (shell?.clearRunningMarker) shell.clearRunningMarker(running)
        else rmSync(running, { force: true })
      } finally {
        release()
      }
    })()
  }
  try {
    const createdPlugins = createPluginHost({ definitions, directory: desktopDir, logger, recoveryReason: undefined })
    plugins = createdPlugins
    const { active } = createdPlugins
    const catalog: MutablePluginCatalog = createdPlugins.catalog
    const hostContext = { shell, catalog, localeState: (): ResolvedLocaleState => readResolvedLocale(localeFile) }
    catalog.interrupted = existsSync(running)
    writeFileSync(running, JSON.stringify({ pid: process.pid }), { mode: 0o600 })
    const resources = createResources({ env: {}, homeRoot: root })
    let installationExisting: unknown
    if (createdPlugins.needsData) {
      try {
        await createMigrationRepository({ resources }).recover()
        if (createdPlugins.planned.has('desktop.hello')) {
          installationExisting = await detectDesktopInstallation({ resources })
        }
        await resources.ensureLayout({ logger, include: createdPlugins.layout })
      } catch (error: unknown) {
        logger.warn?.('[desktop] 数据准备失败', error)
        createdPlugins.freeze('数据恢复未完成，业务已暂停。请检查数据目录并重启。')
      }
    }
    await createdPlugins.start({
      resources,
      desktopResources: withDesktopPaths(resources, desktopDir),
      desktopDir,
      registry,
      hostContext,
      logger,
      onPreferenceChange,
      installationExisting,
      ready,
      pluginVersion,
      sendTurn,
      episodeMemory,
      workMemory,
      scheduledWorkBridge,
      workHandoffBridge,
      onWorkReadTurns: (readTurns: unknown) => workReport?.markReadReported(readTurns),
    })
    resume()
    await createdPlugins.settle()
    const createdTransport = createTransport(registry, hostContext, localeFile, onLocaleChange)
    transport = createdTransport
    const { server } = createdTransport
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => done())
    })
    const address = server.address()
    const listeningPort = address && typeof address === 'object' ? address.port : 0
    const modules: DesktopModules = Object.fromEntries([...active].map(([id, api]) => [id.split('.')[1], api]))
    const hostHandle: PageHostHandle = {
      port: listeningPort,
      notice: registry.notice,
      hostContext,
      catalog,
      setEnabled(input: unknown): string {
        const revision = createdPlugins.setEnabled(input)
        if (!reportEnabled(hostHandle)) workReport?.revoke()
        return revision
      },
      preferences: modules.preferences?.get?.() || { preventIdleSleep: false },
      locale: (): ResolvedLocaleState => readResolvedLocale(localeFile),
      modules,
      runtime: active.get('companion.chat') || registry,
      close,
    }
    if (modules.chat && workReportBridge) {
      const chatModule = modules.chat
      const coordinator: WorkReportCoordinator = createWorkReportCoordinator({
        runtime: chatModule,
        bridge: workReportBridge,
        isEnabled: () => reportEnabled(hostHandle),
        getActiveSessionId: getActiveSessionId ?? (() => {
          if (modules.proactive?.service?.activeSessionId) {
            return modules.proactive.service.activeSessionId()
          }
          if (shell?.requirePanelSession === true) return null
          return chatModule.sessionId
        }),
        isQuiet: isReportQuiet ?? ((sessionId: string, now = Date.now()) => {
          try {
            if (clampToActiveWindow(now) !== now) return true
            if (modules.voice?.isConversationActive(sessionId)) return true
            return Boolean(modules.abs?.service.inspect().clockView.rest.resting)
          } catch {
            return true
          }
        }),
        buildBasePrompt: () => buildCompanionBasePrompt(active.get('companion.persona') || {}, []),
        ...(reportCoalesceMs !== undefined ? { coalesceMs: reportCoalesceMs } : {}),
        ...(reportRetryDelayMs !== undefined ? { retryDelayMs: reportRetryDelayMs } : {}),
        logger,
      })
      workReport = coordinator
      hostHandle.workReport = coordinator
    }
    const home = active.get('desktop.home')
    installViewRouter({
      registry,
      resources,
      hostContext,
      home: isHomePage(home) ? home : undefined,
      isActive: id => active.has(id),
      getOwnerAvatar: () => modules.preferences?.get?.().ownerAvatar ?? null,
    })
    return hostHandle
  } catch (error) {
    await close()
    throw error
  }
}

export async function runDesktopParent(options: StartPageServerOptions = {}): Promise<void> {
  const output: ControlOutput = (key, value) => {
    process.stdout.write(`${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}\n`)
  }
  const onPreferenceChange = (prefs: PreferencesState): void => output('PREF:preventIdleSleep', prefs.preventIdleSleep ? 1 : 0)
  const onLocaleChange = (state: ResolvedLocaleState): void => output('PREF:locale', state.resolvedLocale)
  let host: PageHostHandle | undefined
  const scheduledWorkBridge: ScheduledWorkBridgeLike = options.scheduledWorkBridge ?? createScheduledWorkBridge(frame => output('SCHEDULED_WORK', frame))
  scheduledWorkBridge.ready = false
  const workHandoffBridge: WorkHandoffBridge = options.workHandoffBridge ?? createWorkHandoffBridge({
    send: (frame: unknown) => output('WORK_HANDOFF', frame),
    isEnabled: () => handoffEnabled(host),
  })
  const workReportBridge: WorkReportBridge = options.workReportBridge ?? createWorkReportBridge({
    send: (frame: unknown) => output('WORK_REPORT_READ', frame),
    isEnabled: () => reportEnabled(host),
  })
  const startedHost = await startPageServer({
    ...options,
    onPreferenceChange,
    onLocaleChange,
    scheduledWorkBridge,
    workHandoffBridge,
    workReportBridge,
  })
  host = startedHost
  const extension = options.shell?.attach?.(startedHost.catalog, output)
  const control = createInterface({ input: process.stdin })
  let stopping = false
  async function shutdown(): Promise<void> {
    if (stopping) return
    stopping = true
    scheduledWorkBridge.close?.()
    workReportBridge.close?.()
    workHandoffBridge.close?.()
    extension?.close()
    control.close()
    process.stdin.pause()
    await startedHost.close()
    output('SHUTDOWN', 'OK')
  }
  if (process.env.CHONKYFISH_DESKTOP_PARENT === '1') control.once('close', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  control.on('line', line => {
    if (stopping) return
    try {
      if (options.shell?.maxControlBytes && Buffer.byteLength(line) > options.shell.maxControlBytes) throw new Error('管理命令过长')
      const parsed: unknown = JSON.parse(line)
      if (!isPlainRecord(parsed)) throw new Error('未知管理命令')
      const command = parsed
      if (command.type === 'shutdown') return void shutdown()
      if (command.type === 'scheduledWorkReady' && Object.keys(command).length === 1) {
        scheduledWorkBridge.ready = true
        void startedHost.modules.schedule?.host?.scan()
        return
      }
      if (command.type === 'scheduledWorkResult') {
        scheduledWorkBridge.receive(command)
        return
      }
      if (command.type === DESKTOP.scheduledTasks.command) {
        void handleScheduledTaskCommand(startedHost, command).then(result => output(DESKTOP.scheduledTasks.reply, result))
        return
      }
      if (command.type === 'work.handoff.result') {
        workHandoffBridge.receive?.(command)
        return
      }
      if (command.type === 'work.report.read.result') {
        workReportBridge.receive?.(command)
        return
      }
      if (command.type === 'work.report.event') {
        if (reportEnabled(startedHost)) startedHost.workReport?.enqueue(command)
        return
      }
      if (extension?.handle(command)) return
      if (command.type === 'pet.availability') {
        const { requestId } = command
        if (Object.keys(command).length === 2 && typeof requestId === 'string' &&
          requestId.length <= DESKTOP.work.maxRequestIdChars && REQUEST_ID_RE.test(requestId)) {
          output('PET_AVAILABILITY', { requestId, available: petAvailable(startedHost) })
        }
        return
      }
      if (command.type !== 'plugins.set') throw new Error('未知管理命令')
      const revision = startedHost.setEnabled(command)
      output('PLUGINS', startedHost.catalog)
      output('PLUGIN_RESULT', { ok: true, revision })
    } catch (error: unknown) {
      output('PLUGIN_RESULT', { ok: false, error: errorMessage(error) })
    }
  })
  output('PLUGINS', startedHost.catalog)
  output('PORT', startedHost.port)
  onPreferenceChange(startedHost.preferences)
  onLocaleChange(startedHost.locale())
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDesktopParent()
}
