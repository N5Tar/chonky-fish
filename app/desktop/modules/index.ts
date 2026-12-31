/** 唯一的桌面内置目录。仅加载随应用审查的工厂，不执行数据目录里的脚本。 */
import type { Resources as DesktopResourcesPort } from '../../shared/resources/index.ts'
import { join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { registerChatRoutes } from '../chat-http.ts'
import { turnWorkHandoff, type TurnWorkHandoffOptions } from '../chat-work.ts'
import { companionCodexPool } from '../companion/codex.ts'
import { buildCompanionPrompt } from '../companion/prompt.ts'
import { createFishRuntime, type DesktopRegistry, type DesktopToolDef, type DesktopRouteSpec, type FishRuntimeOptions, type SessionEntry } from '../fish-runtime.ts'
import { createPiHost } from '../pi-host.ts'
import type { PluginDefinition, PluginHostCatalog, PluginRouteSpec, PluginStartPayload } from '../plugin-host.ts'
import { installModelConnections, type ModelConnectionsHostContext } from '../providers/http.ts'
import { modelPlugin } from '../providers/manifest.ts'
import { managerGrant, scheduleGrant } from '../scheduled-work.ts'
import { workPlugins } from '../work/manifest.ts'
import { companionWorkSearch } from '../work/memories/companion-read.ts'
import type { DesktopHostContext } from '../pages/ui-shell.ts'
import { install as installTools } from './builtin-tools.ts'
import { install as installConfig } from './config.ts'
import { contributions } from './contributions.ts'
import { cuaPlugin } from './cua-http.ts'
import { install as installCuaTools } from './cua-tools.ts'
import { absPlugin, connectionPlugin, diaryPlugin, homePlugin, socialPlugin } from './desktop-services.ts'
import { createEpisodeMemory, type EpisodeMemoryService, type EpisodeProviderConfig } from './episode-memory.ts'
import { install as installHello, type HelloContext, type PerceptionServiceLike } from './hello.ts'
import { installMcpManager, type McpToolsPeer } from './mcp-manager.ts'
import { install as installMcpTools } from './mcp-tools.ts'
import { install as installMemory, type MemoryRuntimeSource } from './memory.ts'
import { installPage, installUiAssets } from './pages.ts'
import { statePlugin, type PanelHandle } from './panel-state.ts'
import { install as installPreferences, type PreferencesContext } from './preferences.ts'
import { install as installProactive, type ProactiveResources } from './proactive.ts'
import { scheduledTasksPlugin, type PluginCatalog, type ScheduledTasksPeer } from './scheduled-tasks.ts'
import { migrationPlugin, perceptionPlugin, schedulePlugin, skillsPlugin, type ScheduledWorkBridgePort } from './services.ts'
import type { SchedulePorts } from '../../shared/adapters/schedule/index.ts'
import { install as installSocialTools, type SocialRuntime, type SocialServicePort } from './social-tools.ts'
import { install as installTasks, type DesktopTaskProvider } from './tasks.ts'
import { install as installVoice, type DesktopVoiceRuntime } from './voice.ts'

type RouteHandler = DesktopRouteSpec['handler']

interface SharedLogger {
  warn?(...args: unknown[]): void
  info?(...args: unknown[]): void
}

interface RuntimeRoutesPort {
  register(registration: DesktopRouteSpec): () => void
}

interface RuntimeToolsPort {
  register(tool: object & { readonly name: string }, options?: { when?(): boolean }): () => void
  has(name: string): boolean
  definitions(): Array<{ function?: { name?: string } }>
  execute(name: string, args: unknown, context?: Record<string, unknown>): Promise<string>
}

type ChatModuleHandle = ReturnType<typeof createFishRuntime>
type ChatOptions = Pick<FishRuntimeOptions, 'logger' | 'notice' | 'desktopName' | 'sessionFile' | 'getProvider' | 'getCodex' | 'lockSelection' | 'assemblePrompt'>

interface ModelsModuleHandle {
  getProvider(): (EpisodeProviderConfig & DesktopTaskProvider) | null | undefined
  selectedAdapter: NonNullable<FishRuntimeOptions['getCodex']>
  lock: NonNullable<FishRuntimeOptions['lockSelection']>
}

interface MemoryModuleHandle {
  readonly episodes?: EpisodeMemoryService
  pause?(): void
}

interface ManagerModuleHandle {
  canDelegate(): boolean
  delegate(...args: unknown[]): Promise<unknown>
}

interface ProactiveModuleHandle {
  readonly service?: { activeSessionId(): string | null }
}

interface StateModuleHandle {
  readonly panel: PanelHandle
}

interface AbsModuleHandle {
  readonly service?: { syncClock(): unknown }
}

interface SocialModuleHandle {
  readonly social?: SocialServicePort & {
    capabilityState?(): { readonly dingtalk?: { readonly connected: boolean; readonly ownerBound: boolean } }
  }
}

interface PerceptionModuleHandle {
  readonly ready?: Promise<unknown>
  getService?(): (PerceptionServiceLike & { suspendForMigration(): Promise<unknown>; adoptImportedPreference?(): unknown }) | null | undefined
}

interface PiModuleHandle {
  send(text: string, options: { readonly signal: AbortSignal; readonly extractionPrompt: string }): Promise<{ readonly text: string }>
}

type ScopedToolsPort = Partial<RuntimeToolsPort>
type ScopedOnPort = (event: string, listener: (...args: unknown[]) => void) => () => void

interface ScopedRuntime {
  readonly notice?: string
  routes?: RuntimeRoutesPort
  on?: ScopedOnPort
  tools?: ScopedToolsPort
  readonly sessionId?: string
  readonly epoch?: string
  isRunning?: () => boolean
  getEntries?: () => SessionEntry[]
  deliver?: ChatModuleHandle['deliver']
  send?: ChatModuleHandle['send']
  stop?: ChatModuleHandle['stop']
}

interface ScopedCtx {
  readonly logger?: SharedLogger
  readonly connection: ReturnType<DesktopRegistry['shim']>['connection']
  readonly get?: unknown
  webServer?: RuntimeRoutesPort
  on?: ScopedOnPort
  off?: unknown
  tools?: ScopedToolsPort
}

type StorageRootsOption = PreferencesContext['hostContext'] extends { readonly shell?: { readonly storageRoots?: infer S } } ? S : undefined

interface DesktopHostShell extends NonNullable<DesktopHostContext['shell']> {
  readonly name?: string
  readonly storageRoots?: StorageRootsOption
  readonly requirePanelSession?: boolean
  companionBundle?(): Promise<string> | string
  voiceBundle?(): Promise<string> | string
}

interface DesktopPluginHostContext extends DesktopHostContext, ModelConnectionsHostContext {
  readonly catalog: PluginHostCatalog & PluginCatalog
  readonly shell?: DesktopHostShell
}

interface DesktopPluginHostPayload extends PluginStartPayload<DesktopPluginDefinition> {
  readonly registry: DesktopRegistry
  readonly resources: DesktopResourcesPort
  readonly desktopResources: ProactiveResources
  readonly desktopDir: string
  readonly hostContext: DesktopPluginHostContext
  readonly logger?: SharedLogger
  readonly ready: Promise<unknown>
  readonly pluginVersion?: string
  readonly installationExisting?: boolean
  readonly episodeMemory?: EpisodeMemoryService
  readonly scheduledWorkBridge?: ScheduledWorkBridgePort | null
  readonly onPreferenceChange?: PreferencesContext['onPreferenceChange']
  readonly workMemory?: { readonly enabled: () => boolean }
  readonly workHandoffBridge?: TurnWorkHandoffOptions['bridge']
  readonly onWorkReadTurns?: TurnWorkHandoffOptions['onReadTurns']
  readonly sendTurn?: FishRuntimeOptions['sendTurn']
}

interface DesktopPluginContext {
  readonly resources: DesktopResourcesPort
  readonly hostContext: DesktopPluginHostContext
  readonly logger?: SharedLogger
  isActive(id: string): boolean
}

interface DesktopPluginPorts {
  readonly runtime: ScopedRuntime
  readonly ctx: ScopedCtx
  route(path: string, handler: RouteHandler, kind?: 'exact' | 'prefix'): () => void
  peer(id: string): unknown
  readonly resources: DesktopResourcesPort
  readonly hostContext: DesktopPluginHostContext
  readonly logger?: SharedLogger
  isActive(id: string): boolean
  readonly context: DesktopPluginContext
  track(release: () => unknown): () => unknown
  readonly ready: Promise<unknown>
  readonly signal: AbortSignal
  readonly notice?: string
  readonly scheduledWorkBridge?: ScheduledWorkBridgePort | null
  readonly desktopDir?: string
  readonly onPreferenceChange?: PreferencesContext['onPreferenceChange']
  readonly episodeMemory?: EpisodeMemoryService
  createEpisodes?(): EpisodeMemoryService
  createChatRuntime?(options: ChatOptions): ChatModuleHandle
  readonly desktopResources?: ProactiveResources
  readonly pluginVersion?: string
  readonly installationExisting?: boolean
}

interface DesktopPluginOptions {
  readonly version?: string
  readonly api?: number
  readonly platforms?: readonly string[]
  readonly activation?: 'startup' | 'window'
  readonly requires?: readonly string[]
  readonly optional?: readonly string[]
  readonly notify?: readonly string[]
  readonly views?: readonly string[]
  readonly defaultEnabled?: boolean
  readonly defaultWith?: string
  readonly required?: boolean
  readonly recovery?: boolean
  readonly local?: boolean
  readonly follows?: string
  readonly introducedAfter?: number
  readonly native?: string
  readonly page?: string
  readonly paths?: readonly PluginRouteSpec[]
  readonly tools?: readonly string[]
  readonly toolPrefix?: string | null
  readonly layout?: string
}

export interface DesktopPluginDefinition extends PluginDefinition {
  readonly platforms: readonly string[]
  readonly activation: 'startup' | 'window'
  readonly optional: readonly string[]
  readonly notify?: readonly string[]
  readonly page?: string
}

type DesktopPluginInstaller = (ports: DesktopPluginPorts) => unknown

function isObjectValue(value: unknown): value is object {
  return value !== null && typeof value === 'object'
}

function hasClose(value: unknown): value is { close(): unknown } {
  return isObjectValue(value) && 'close' in value && typeof value.close === 'function'
}

function isVoiceRuntime(runtime: ScopedRuntime): runtime is ScopedRuntime & DesktopVoiceRuntime {
  return typeof runtime.sessionId === 'string' && !!runtime.routes && !!runtime.on && !!runtime.isRunning
    && !!runtime.send && !!runtime.stop && !!runtime.getEntries
}

function isTool(tool: { readonly name: string }): tool is DesktopToolDef {
  return 'execute' in tool && typeof tool.execute === 'function'
}

function isRuntimeWithRoutes(runtime: ScopedRuntime): runtime is ScopedRuntime & { readonly routes: RuntimeRoutesPort } {
  return runtime.routes !== undefined
}

function isRuntimeWithTools(runtime: ScopedRuntime): runtime is ScopedRuntime & { readonly tools: Pick<RuntimeToolsPort, 'register'> } {
  return typeof runtime.tools?.register === 'function'
}

function isRuntimeWithDynamicTools(
  runtime: ScopedRuntime,
): runtime is ScopedRuntime & { readonly tools: Pick<RuntimeToolsPort, 'register'>; readonly on: ScopedOnPort } {
  return typeof runtime.tools?.register === 'function' && typeof runtime.on === 'function'
}

function isRuntimeWithMemory(runtime: ScopedRuntime): runtime is ScopedRuntime & MemoryRuntimeSource {
  return typeof runtime.on === 'function'
}

function isRuntimeWithTasks(
  runtime: ScopedRuntime,
): runtime is ScopedRuntime & {
  readonly sessionId: string
  readonly getEntries: () => SessionEntry[]
  readonly deliver: ChatModuleHandle['deliver']
  readonly on: ScopedOnPort
  readonly tools: RuntimeToolsPort
} {
  return typeof runtime.sessionId === 'string'
    && typeof runtime.getEntries === 'function'
    && typeof runtime.deliver === 'function'
    && typeof runtime.on === 'function'
    && typeof runtime.tools?.has === 'function'
    && typeof runtime.tools?.definitions === 'function'
    && typeof runtime.tools?.execute === 'function'
    && typeof runtime.tools?.register === 'function'
}

function isRuntimeWithSocial(runtime: ScopedRuntime): runtime is ScopedRuntime & SocialRuntime {
  return typeof runtime.sessionId === 'string'
    && typeof runtime.isRunning === 'function'
    && typeof runtime.deliver === 'function'
    && typeof runtime.on === 'function'
    && typeof runtime.tools?.register === 'function'
}

function isRuntimeWithSchedule(
  runtime: ScopedRuntime,
): runtime is ScopedRuntime & { readonly isRunning: () => boolean } {
  return typeof runtime.isRunning === 'function'
}

function isRuntimeWithOn(runtime: ScopedRuntime): runtime is ScopedRuntime & { readonly on: ScopedOnPort } {
  return typeof runtime.on === 'function'
}

function requireRoutesPort(runtime: ScopedRuntime): RuntimeRoutesPort {
  if (!isRuntimeWithRoutes(runtime)) throw new Error('插件缺少路由端口')
  return runtime.routes
}

function requireDesktopDir(desktopDir: string | undefined): string {
  if (typeof desktopDir !== 'string' || !desktopDir) throw new Error('插件缺少桌面目录')
  return desktopDir
}

function requireSchedulePorts(ctx: ScopedCtx): SchedulePorts {
  const register = ctx.tools?.register
  if (typeof register !== 'function' || !ctx.webServer) throw new Error('日程插件缺少工具或路由端口')
  return {
    tools: {
      register: tool => register(tool),
    },
    webServer: ctx.webServer,
    logger: ctx.logger,
  }
}

function asModelsHandle(value: unknown): ModelsModuleHandle | undefined {
  if (!isObjectValue(value) || !('getProvider' in value) || typeof value.getProvider !== 'function') return undefined
  if (!('selectedAdapter' in value) || typeof value.selectedAdapter !== 'function') return undefined
  if (!('lock' in value) || typeof value.lock !== 'function') return undefined
  return value as ModelsModuleHandle
}

function asMemoryHandle(value: unknown): MemoryModuleHandle | undefined {
  return isObjectValue(value) ? value as MemoryModuleHandle : undefined
}

function asManagerHandle(value: unknown): ManagerModuleHandle | undefined {
  if (!isObjectValue(value) || !('canDelegate' in value) || typeof value.canDelegate !== 'function') return undefined
  if (!('delegate' in value) || typeof value.delegate !== 'function') return undefined
  return value as ManagerModuleHandle
}

function asChatHandle(value: unknown): ChatModuleHandle | undefined {
  if (!isObjectValue(value) || !('sessionId' in value) || !('epoch' in value)) return undefined
  return value as ChatModuleHandle
}

function asMcpToolsPeer(value: unknown): McpToolsPeer | undefined {
  if (!isObjectValue(value) || !('listRegistered' in value) || typeof value.listRegistered !== 'function') return undefined
  if (!('changed' in value) || typeof value.changed !== 'function') return undefined
  return value as McpToolsPeer
}

function asProactiveHandle(value: unknown): ProactiveModuleHandle | undefined {
  return isObjectValue(value) ? value as ProactiveModuleHandle : undefined
}

function asScheduledTasksPeer(value: unknown): ScheduledTasksPeer {
  if (!isObjectValue(value) || !('service' in value) || !('getTarget' in value) || !('work' in value) || !('canWork' in value)) {
    throw new Error('定时任务管理缺少日程服务端口')
  }
  return value as ScheduledTasksPeer
}

function asStateHandle(value: unknown): StateModuleHandle {
  if (!isObjectValue(value) || !('panel' in value) || !isObjectValue(value.panel)) {
    throw new Error('首次设置缺少面板状态端口')
  }
  return value as StateModuleHandle
}

function asPerceptionHandle(value: unknown): PerceptionModuleHandle | undefined {
  return isObjectValue(value) ? value as PerceptionModuleHandle : undefined
}

function asAbsHandle(value: unknown): AbsModuleHandle | undefined {
  return isObjectValue(value) ? value as AbsModuleHandle : undefined
}

function asSocialHandle(value: unknown): SocialModuleHandle | undefined {
  return isObjectValue(value) ? value as SocialModuleHandle : undefined
}

function asPiHandle(value: unknown): PiModuleHandle | undefined {
  if (!isObjectValue(value) || !('send' in value) || typeof value.send !== 'function') return undefined
  return value as PiModuleHandle
}

function asPersonaHandle(value: unknown): object | undefined {
  return isObjectValue(value) ? value : undefined
}

function isHostPayload(rawHost: PluginStartPayload): rawHost is DesktopPluginHostPayload {
  return 'registry' in rawHost && 'resources' in rawHost && 'hostContext' in rawHost
}

function scopedPorts(
  { registry, active, entry, track, signal }: DesktopPluginHostPayload,
  declaredOptional: readonly string[] = [],
): {
  readonly runtime: ScopedRuntime
  readonly ctx: ScopedCtx
  route(path: string, handler: RouteHandler, kind?: 'exact' | 'prefix'): () => void
  peer(id: string): unknown
} {
  const chat = asChatHandle(active.get('companion.chat'))
  const has = (permission: string): boolean => entry.permissions.includes(permission)
  const allowedPeers = new Set([
    ...(entry.requires || []),
    ...(entry.optional || []),
    ...declaredOptional,
    ...(entry.notify || []),
  ])
  const peer = (id: string): unknown => {
    if (!allowedPeers.has(id)) throw new Error(`未声明的插件依赖 ${id}`)
    return active.get(id)
  }
  const runtime: ScopedRuntime = { notice: registry.notice }
  const shim = registry.shim()
  const ctx: ScopedCtx = { logger: shim.logger, connection: shim.connection, get: shim.get }
  if (has('routes')) {
    ctx.webServer = runtime.routes = {
      register(registration) {
        signal.throwIfAborted()
        if (!entry.paths?.some(({ path, kind }) => path === registration.path && kind === (registration.kind || 'exact'))) {
          throw new Error(`未声明的插件路由 ${registration.path}`)
        }
        return track(registry.routes.register(registration))
      },
    }
  }
  if (has('events')) {
    ctx.on = runtime.on = (event, listener) => {
      signal.throwIfAborted()
      return track(registry.on(event, listener))
    }
    ctx.off = shim.off
  }
  if (has('tools')) {
    ctx.tools = runtime.tools = {
      register(tool, options) {
        signal.throwIfAborted()
        const toolName = tool && typeof tool === 'object' && 'name' in tool && typeof tool.name === 'string' ? tool.name : ''
        if (!entry.tools?.includes(toolName) && !(entry.toolPrefix && toolName.startsWith(entry.toolPrefix))) {
          throw new Error(`未声明的插件工具 ${toolName}`)
        }
        if (!isTool(tool)) throw new TypeError('tool needs name and execute')
        return track(registry.tools.register(tool, options))
      },
    }
  }
  if (has('tools.inspect')) {
    runtime.tools = { ...runtime.tools, has: registry.tools.has }
  }
  if (has('tools.execute')) {
    runtime.tools = {
      ...runtime.tools,
      definitions: registry.tools.definitions,
      execute: registry.tools.execute,
    }
  }
  if (chat && (has('chat.read') || has('chat.deliver'))) {
    Object.defineProperties(runtime, {
      sessionId: { get: () => chat.sessionId },
      epoch: { get: () => chat.epoch },
    })
    runtime.isRunning = chat.isRunning
    if (has('chat.read')) runtime.getEntries = chat.getEntries
    if (has('chat.deliver')) runtime.deliver = chat.deliver
    if (has('chat.send')) {
      runtime.send = chat.send
      runtime.stop = chat.stop
    }
  }
  const route = (path: string, handler: RouteHandler, kind: 'exact' | 'prefix' = 'exact'): (() => void) =>
    requireRoutesPort(runtime).register({ kind, path, handler })
  return { runtime, ctx, route, peer }
}

function plugin(
  id: string,
  title: string,
  permissions: readonly string[],
  install: DesktopPluginInstaller | null,
  options: DesktopPluginOptions = {},
): DesktopPluginDefinition {
  const declaredOptional = options.optional || []
  const contrib = contributions(id)
  return {
    id,
    title,
    group: id.split('.')[0],
    permissions,
    version: '1.0.0',
    api: DESKTOP.plugins.api,
    platforms: ['macos'],
    activation: 'startup',
    requires: [],
    optional: [],
    views: [],
    defaultEnabled: true,
    required: false,
    ...contrib,
    ...options,
    async start(rawHost) {
      if (!isHostPayload(rawHost)) throw new Error(`插件宿主上下文无效：${id}`)
      const host = rawHost
      const { runtime, ctx, route, peer } = scopedPorts(host, declaredOptional)
      const { resources, hostContext, logger, active, track, ready, entry } = host
      const context: DesktopPluginContext = { resources, hostContext, logger, isActive: key => active.has(key) }
      const ports: DesktopPluginPorts = {
        runtime,
        ctx,
        route,
        peer,
        ...context,
        context,
        track,
        ready,
        signal: host.signal,
        notice: runtime.notice,
        ...(entry.id === scheduleGrant.id && { scheduledWorkBridge: host.scheduledWorkBridge }),
        ...(entry.id === 'desktop.preferences' && { desktopDir: host.desktopDir, onPreferenceChange: host.onPreferenceChange }),
        ...((entry.id === 'connections.models' || entry.id === 'companion.pi') && { desktopDir: host.desktopDir }),
        ...(entry.id === 'companion.memory' && {
          episodeMemory: host.episodeMemory,
          createEpisodes: () => createEpisodeMemory({
            resources,
            enabled: () => !host.signal.aborted && resources.getConfig().memory?.enabled === true,
            getProvider: () => asModelsHandle(peer('connections.models'))?.getProvider(),
            getPi: () => asPiHandle(peer('companion.pi')),
          }),
        }),
        ...(entry.id === 'companion.chat' && {
          desktopDir: host.desktopDir,
          createChatRuntime: (opts: ChatOptions) => createFishRuntime({
            ...opts,
            registry: host.registry,
            sendTurn: host.sendTurn,
            getEpisodes: () => asMemoryHandle(active.get('companion.memory'))?.episodes,
            workMemory: companionWorkSearch(host.desktopDir, host.workMemory ?? {
              enabled: () => active.has('work.memories') && active.has('companion.memory')
                && !host.signal.aborted && resources.getConfig().memory?.enabled === true,
            }),
            workHandoff: ({ sessionId, epoch, messageId, ownerText, signal }) => turnWorkHandoff({
              ownerText,
              schedule: {
                enabled: () => {
                  const manager = asManagerHandle(active.get(managerGrant.id))
                  const activeChat = asChatHandle(active.get('companion.chat'))
                  return Boolean(manager?.canDelegate()) && activeChat?.epoch === epoch && activeChat?.sessionId === sessionId
                },
                create: async (...args) => asManagerHandle(active.get(managerGrant.id))?.delegate(...args),
              },
              bridge: host.workHandoffBridge,
              source: null,
              origin: { sessionId, epoch, messageId },
              signal,
              onReadTurns: host.onWorkReadTurns,
              enabled: () => !host.signal.aborted
                && active.has(DESKTOP.work.companion.pluginId)
                && active.has('work.workspace')
                && active.has('companion.chat')
                && host.hostContext.catalog.plugins.find(p => p.id === DESKTOP.work.companion.pluginId)?.enabled === true,
            }),
          }),
        }),
        ...((entry.id === 'companion.proactive' || entry.id === 'companion.schedule') && { desktopResources: host.desktopResources }),
        ...(entry.id === 'desktop.migration' && { pluginVersion: host.pluginVersion }),
        ...(entry.id === 'desktop.hello' && { installationExisting: host.installationExisting }),
      }
      const api = await install?.(ports)
      if (entry.page) {
        try {
          if (!isRuntimeWithRoutes(runtime)) throw new Error('页面插件缺少路由端口')
          installPage(runtime, context, entry.page)
        } catch (error) {
          if (hasClose(api)) await api.close()
          throw error
        }
      }
      return api
    },
  }
}

function persona({ resources, isActive }: DesktopPluginPorts) {
  return {
    statePath: resources.paths.state,
    profileDirectory: resources.paths.personalProfile,
    isActive,
  }
}

async function chatPlugin({ runtime, logger, notice, peer, desktopDir, hostContext, createChatRuntime }: DesktopPluginPorts): Promise<ChatModuleHandle> {
  if (!createChatRuntime) throw new Error('陪伴聊天缺少运行时工厂')
  const models = asModelsHandle(peer('connections.models'))
  const chat = createChatRuntime({
    logger,
    notice,
    desktopName: hostContext.shell?.name,
    sessionFile: join(requireDesktopDir(desktopDir), DESKTOP.files.session),
    getProvider: () => models?.getProvider(),
    getCodex: target => models?.selectedAdapter(target),
    lockSelection: (executor: unknown, selection: unknown) => models?.lock(executor, selection),
    assemblePrompt: input => buildCompanionPrompt({
      ...input,
      personaContext: asPersonaHandle(peer('companion.persona')),
    }),
  })
  try {
    // Pass chat directly (not { ...chat }) so sessionId / epoch getters stay live.
    registerChatRoutes(chat, { routes: requireRoutesPort(runtime) })
    return chat
  } catch (error) {
    await chat.close()
    throw error
  }
}

const chatDeps = ['companion.chat'] as const
const native = (key: string, requires: readonly string[] = []) => ({ native: key, requires, local: true })
const page = (key: string) => ({ page: key, views: [key] })

export const desktopPlugins: readonly DesktopPluginDefinition[] = [
  plugin('desktop.plugins', '插件管理', ['routes', 'plugins.manage'], ({ runtime, context }) => {
    if (!isRuntimeWithRoutes(runtime)) throw new Error('插件管理缺少路由端口')
    installUiAssets(runtime, context)
    installPage(runtime, context, DESKTOP.scheduledTasks.view)
  }, { page: 'plugins', views: ['plugins', DESKTOP.scheduledTasks.view], ...native('plugins'), required: true, recovery: true }),
  plugin('desktop.appearance', '外观与皮肤', [], null, {
    ...native('appearance', ['desktop.plugins']),
    defaultWith: 'desktop.plugins',
    introducedAfter: DESKTOP.plugins.preAppearanceSchema,
  }),
  plugin('desktop.home', '桌面主页', ['routes'], homePlugin, { ...native('home'), views: ['home'] }),
  plugin('desktop.ui-kit', '组件库', ['routes'], null, { ...page('ui-kit'), local: true }),
  plugin('desktop.preferences', '桌面偏好', ['routes', 'power'], ({ runtime, context, desktopDir, onPreferenceChange }) =>
    installPreferences({ routes: requireRoutesPort(runtime) }, { ...context, desktopDir, onPreferenceChange }),
    native('preferences')),
  plugin('desktop.config', '系统设置', ['routes', 'config.write'], ({ runtime, context, peer }) =>
    installConfig({ routes: requireRoutesPort(runtime) }, {
      ...context,
      onMemoryPause: () => asMemoryHandle(peer('companion.memory'))?.pause?.(),
    }),
    { ...page('preferences'), notify: ['companion.memory'] }),
  plugin(modelPlugin.id, '模型', modelPlugin.permissions, ports => installModelConnections({
    desktopDir: requireDesktopDir(ports.desktopDir),
    resources: ports.resources,
    signal: ports.signal,
    hostContext: ports.hostContext,
    peer: id => {
      const candidate = ports.peer(id)
      return isObjectValue(candidate) ? candidate as ReturnType<Parameters<typeof installModelConnections>[0]['peer']> : undefined
    },
    route: (path, handler, mode) => ports.route(path, handler, mode === 'prefix' ? 'prefix' : 'exact'),
    notice: ports.notice,
  }), { views: ['models'], optional: ['companion.codex'] }),
  plugin('connections.mcp', 'MCP 服务', ['routes', 'mcp.manage', 'network', 'process'], ports =>
    connectionPlugin({
      resources: ports.resources,
      hostContext: ports.hostContext,
      route: ports.route,
      notice: ports.notice,
      signal: ports.signal,
      onChange: scope => asMcpToolsPeer(ports.peer('companion.mcp-tools'))?.changed(scope),
    }), { views: ['mcp'], notify: ['companion.mcp-tools'] }),
  plugin('connections.cua', '桌面操控驱动（Cua）', ['routes', 'cua.manage', 'process'], ports =>
    cuaPlugin({
      resources: ports.resources,
      hostContext: ports.hostContext,
      route: ports.route,
      notice: ports.notice,
      signal: ports.signal,
      onChange: scope => asMcpToolsPeer(ports.peer('companion.cua-tools'))?.changed(scope),
    }), { views: ['cua'], notify: ['companion.cua-tools'], defaultEnabled: false, introducedAfter: DESKTOP.plugins.preCuaSchema }),
  plugin('companion.state', '陪伴资料', ['routes', 'state.write'], ports => statePlugin({
    resources: ports.resources,
    route: ports.route,
    isActive: ports.isActive,
  })),
  plugin('companion.wallet', '零花钱与投喂', ['wallet.write'], null, { requires: ['companion.state'], views: ['wallet'] }),
  plugin('companion.persona', '鱼鱼人格', ['profile.read'], persona, { requires: ['companion.state'], views: ['settings'] }),
  plugin('companion.pi', 'Pi 全权限兼容驱动', ['full-access', 'process'], ({ peer, desktopDir }) =>
    createPiHost({
      sessionDir: join(requireDesktopDir(desktopDir), DESKTOP.files.piSessions),
      personaContext: asPersonaHandle(peer('companion.persona')),
    }),
    { requires: ['companion.persona', 'connections.models'], defaultEnabled: false }),
  plugin('companion.codex', '桌宠 Codex CLI', ['process', 'network', 'models.use'], () => companionCodexPool(),
    { requires: ['connections.models'], defaultEnabled: false }),
  plugin('companion.chat', '悄悄话', ['routes', 'session.write', 'models.use'], chatPlugin,
    { requires: ['companion.persona'], optional: ['connections.models', 'companion.codex'], views: ['chat'] }),
  plugin('companion.tools', '内置工具', ['tools', 'full-access', 'process', 'network'], ({ runtime, context }) => {
    if (!isRuntimeWithTools(runtime)) throw new Error('内置工具插件缺少工具端口')
    return installTools(runtime, context)
  }, { requires: chatDeps }),
  plugin('companion.mcp-tools', 'MCP 工具', ['tools', 'events', 'network', 'process'], ({ runtime, context }) => {
    if (!isRuntimeWithDynamicTools(runtime)) throw new Error('MCP 工具插件缺少工具或事件端口')
    return installMcpTools(runtime, context)
  }, { requires: [...chatDeps, 'connections.mcp'] }),
  plugin('companion.mcp-manager', '鱼鱼管理 MCP', ['tools', 'mcp.manage', 'network', 'process'], ports => {
    if (!isRuntimeWithTools(ports.runtime)) throw new Error('MCP 管理插件缺少工具端口')
    return installMcpManager({
      runtime: ports.runtime,
      resources: ports.resources,
      signal: ports.signal,
      peer: id => asMcpToolsPeer(ports.peer(id)),
      isActive: ports.isActive,
    })
  }, { requires: ['companion.mcp-tools'], defaultWith: 'companion.mcp-tools', introducedAfter: DESKTOP.plugins.preMcpSchema }),
  plugin('companion.cua-tools', '陪伴桌面操控（Cua）', ['tools', 'events', 'cua.use', 'process'], ({ runtime, context }) => {
    if (!isRuntimeWithDynamicTools(runtime)) throw new Error('Cua 工具插件缺少工具或事件端口')
    return installCuaTools(runtime, context)
  }, { requires: [...chatDeps, 'connections.cua'], defaultEnabled: false, introducedAfter: DESKTOP.plugins.preCuaSchema }),
  plugin('companion.proactive', '主动搭话', ['routes', 'chat.deliver'], ({ runtime, context, desktopResources }) => {
    // Pass runtime directly so sessionId / epoch getters stay live.
    if (!isRuntimeWithRoutes(runtime)) throw new Error('主动搭话插件缺少路由端口')
    return installProactive(runtime, { ...context, desktopResources })
  }, { requires: chatDeps }),
  plugin(scheduleGrant.id, '日程', scheduleGrant.permissions, ports => {
    // Pass runtime directly so sessionId / epoch getters stay live.
    const scheduleRuntime = {
      get sessionId() { return ports.runtime.sessionId },
      get epoch() { return ports.runtime.epoch },
      isRunning: () => (isRuntimeWithSchedule(ports.runtime) ? ports.runtime.isRunning() : false),
      ...(ports.runtime.deliver && { deliver: ports.runtime.deliver }),
    }
    return schedulePlugin({
      runtime: scheduleRuntime,
      ctx: requireSchedulePorts(ports.ctx),
      desktopResources: ports.resources,
      ready: ports.ready,
      hostContext: ports.hostContext,
      scheduledWorkBridge: ports.scheduledWorkBridge,
      signal: ports.signal,
      getActiveSessionId: asProactiveHandle(ports.peer('companion.proactive'))?.service?.activeSessionId,
    })
  }, { ...page('schedule'), optional: [...chatDeps, 'companion.proactive'] }),
  plugin(DESKTOP.scheduledTasks.pluginId, '定时任务管理', managerGrant.permissions, ports =>
    scheduledTasksPlugin({
      peer: id => asScheduledTasksPeer(ports.peer(id)),
      hostContext: ports.hostContext,
      signal: ports.signal,
    }), { requires: managerGrant.requires, defaultWith: 'companion.schedule', introducedAfter: DESKTOP.plugins.preScheduledTasksSchema }),
  plugin('companion.skills', '技能', ['tools', 'routes', 'skills.write'], ports => {
    const register = ports.ctx.tools?.register
    if (typeof register !== 'function') throw new Error('技能插件缺少工具端口')
    return skillsPlugin({ ctx: { tools: { register }, webServer: ports.ctx.webServer }, resources: ports.resources, ready: ports.ready })
  }, page('skills')),
  plugin('companion.diary', '日记', ['tools', 'routes', 'diary.write'], ports => {
    if (!isRuntimeWithTools(ports.runtime)) throw new Error('日记插件缺少工具端口')
    return diaryPlugin({
      resources: ports.resources,
      runtime: ports.runtime,
      route: ports.route,
    })
  }, { views: ['diary'], requires: ['companion.state'] }),
  plugin('companion.memory', '记忆', ['events', 'chat.read', 'memory.write'], ({ runtime, context, episodeMemory, createEpisodes }) => {
    if (!isRuntimeWithMemory(runtime)) throw new Error('记忆插件缺少事件端口')
    return installMemory(runtime, { ...context, episodeMemory, createEpisodes })
  }, { requires: chatDeps, optional: ['connections.models', 'companion.pi'] }),
  plugin('companion.perception', '本机感知', ['routes', 'tools', 'perception', 'process'], ports => {
    const register = ports.ctx.tools?.register
    const tools = typeof register === 'function' ? { register } : undefined
    return perceptionPlugin({ ctx: { logger: ports.ctx.logger, tools, webServer: ports.ctx.webServer }, resources: ports.resources, ready: ports.ready })
  }),
  plugin('desktop.migration', '导入与导出', ['routes', 'migration'], ports =>
    migrationPlugin({
      ctx: ports.ctx,
      resources: ports.resources,
      ready: ports.ready,
      pluginVersion: ports.pluginVersion,
      perception: asPerceptionHandle(ports.peer('companion.perception')),
    }), { optional: ['companion.perception'] }),
  plugin('companion.abs', '自主行为', ['routes', 'events', 'chat.deliver', 'tools.inspect', 'timer'], ports => {
    if (!isRuntimeWithOn(ports.runtime)) throw new Error('自主行为插件缺少事件端口')
    return absPlugin({
      resources: ports.resources,
      runtime: ports.runtime,
      route: ports.route,
      track: ports.track,
      ready: ports.ready,
    })
  }, { requires: chatDeps, views: ['abs'] }),
  plugin('companion.social', '社交', ['routes', 'tools', 'events', 'chat.read', 'chat.deliver', 'network'], ports => {
    if (!isRuntimeWithSocial(ports.runtime)) throw new Error('社交插件缺少会话或工具端口')
    return socialPlugin({
      resources: ports.resources,
      runtime: ports.runtime,
      route: ports.route,
      track: ports.track,
    })
  }, { requires: chatDeps, views: ['social'] }),
  plugin('desktop.hello', '首次设置', ['routes', 'onboarding'], ports => {
    if (!isRuntimeWithRoutes(ports.runtime)) throw new Error('首次设置插件缺少路由端口')
    return installHello(ports.runtime, {
      resources: ports.resources,
      isActive: ports.isActive,
      logger: ports.logger,
      installationExisting: ports.installationExisting,
      panel: asStateHandle(ports.peer('companion.state')).panel,
      perception: asPerceptionHandle(ports.peer('companion.perception')),
      absService: asAbsHandle(ports.peer('companion.abs'))?.service,
      social: asSocialHandle(ports.peer('companion.social'))?.social,
    } satisfies HelloContext)
  }, { requires: ['companion.state'], optional: ['companion.abs', 'companion.social', 'companion.perception'], required: true, follows: 'companion.state' }),
  plugin('companion.voice', '语音', ['routes', 'events', 'chat.read', 'chat.send', 'microphone', 'network'],
    ({ runtime, context, ready, ctx }) => {
      if (!isVoiceRuntime(runtime) || !ctx.webServer) throw new Error('语音插件缺少会话、事件或路由端口')
      return installVoice(runtime, { ...context, ctx: { ...ctx, webServer: ctx.webServer }, ready })
    },
    { requires: chatDeps }),
  plugin('companion.tasks', '陪伴任务', ['tools', 'tools.inspect', 'tools.execute', 'events', 'chat.read', 'chat.deliver', 'models.use'],
    ({ runtime, context, peer }) => {
      if (!isRuntimeWithTasks(runtime)) throw new Error('陪伴任务插件缺少会话或工具端口')
      return installTasks(runtime, {
        ...context,
        getProvider: () => asModelsHandle(peer('connections.models'))?.getProvider(),
      })
    }, { requires: [...chatDeps, 'connections.models'] }),
  ...workPlugins.map(entry => plugin(entry.id, entry.title, entry.permissions, null, {
    ...native(entry.native, entry.requires),
    ...entry,
    activation: 'window',
  })),
  plugin('pet.avatar', '桌面大肥鱼', ['native.avatar'], null, native('avatar')),
  plugin('pet.quick-chat', '快捷对话与气泡', ['native.input', 'chat.send'], null, native('quickChat', ['pet.avatar', ...chatDeps])),
]
