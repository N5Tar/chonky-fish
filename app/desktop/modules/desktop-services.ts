import type { Resources } from '../../shared/resources/index.ts'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { ABS_ACTION_VIEWS, ASSETS, DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { createAbsService } from '../../../core/modules/abs/service.ts'
import {
  createAbsActivitiesHttpHandler,
  createAbsHttpHandler,
  type AbsActivitiesServicePort,
  type AbsHttpResourcesPort,
  type AbsHttpServicePort,
} from '../../shared/adapters/abs/http.ts'
import { handleDiaryRequest } from '../../shared/adapters/diary/http.ts'
import { createSocialHttpHandler } from '../../shared/adapters/social/http.ts'
import { createConnectionHandler } from '../../shared/connections/http.ts'
import { platform } from '../../shared/platform/index.ts'
import { createAbsActivityRepository } from '../../shared/storage/abs/sqlite.ts'
import { createAbsStore } from '../../shared/storage/abs/store.ts'
import { createDiaryModule } from '../../shared/storage/diary.ts'
import { createPeerBindings, createSocialService } from '../../shared/storage/social/index.ts'
import { createDesktopAbsHost } from '../abs-host.ts'
import { absPageHtml } from '../abs-page.ts'
import { embeddedPageHtml } from '../embedded-page.ts'
import { loopbackRejection } from '../fish-runtime.ts'
import { homePageHtml } from '../home-page.ts'
import { VIEWS } from '../nav.ts'
import { handleDesktopRuntimeAsset } from '../pages/ui-assets.ts'
import { renderDesktopDocument, type DesktopHostContext } from '../pages/ui-shell.ts'
import { mountMcpPanel, petMcpRequest } from '../ui/mcp-panel.ts'
import { mcpRoutes } from './mcp-routes.ts'
import { install as installSocialTools, type SocialRuntime } from './social-tools.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const mcpTailHtml = `<script>(${mountMcpPanel})(document.getElementById('mcpPage'), (${petMcpRequest})(${JSON.stringify(mcpRoutes)}))()</script>`

interface DesktopAssets {
  readonly avatar: string
  readonly poses: { readonly idle: string }
}

let cachedAssets: DesktopAssets | null = null
let cachedMcpCss: string | null = null

function readAssets(): DesktopAssets {
  if (!cachedAssets) {
    cachedAssets = JSON.parse(readFileSync(join(root, ASSETS.file), 'utf8')) as DesktopAssets
  }
  return cachedAssets
}

function readMcpCss(): string {
  if (cachedMcpCss === null) cachedMcpCss = readFileSync(join(here, '../ui/mcp-panel.css'), 'utf8')
  return cachedMcpCss
}

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => Promise<unknown> | unknown
type RegisterRoute = (path: string, handler: RouteHandler, kind?: 'exact' | 'prefix') => void

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function isCrossSite(request: IncomingMessage): boolean {
  if (loopbackRejection(request) || request.headers?.origin === 'null') return true
  const origin = request.headers?.origin
  if (!origin) return false
  try {
    return new URL(origin).host !== request.headers.host
  } catch {
    return true
  }
}

export interface HomePluginOptions {
  readonly notice?: string
  readonly hostContext?: DesktopHostContext | null
}

export function homePlugin({ notice, hostContext }: HomePluginOptions): { render(): string } {
  return {
    render: () => homePageHtml({ notice, avatarSrc: readAssets().avatar, petSrc: readAssets().poses.idle, hostContext }),
  }
}

export interface ViewRouterOptions {
  readonly registry: {
    readonly notice?: string
    track<T extends () => unknown>(fn: T): T
    readonly routes: {
      register(registration: { readonly path: string; handler: RouteHandler }): () => unknown
    }
  }
  readonly resources: {
    clientState(): { readonly paths: object }
  }
  readonly hostContext: DesktopHostContext & {
    readonly catalog: {
      readonly plugins: readonly { readonly id: string; readonly views: readonly string[] }[]
    }
    readonly shell?: {
      companionBundle?(): Promise<string> | string
    }
  }
  isActive(id: string): boolean
  readonly home?: { render(): string } | null
  readonly getOwnerAvatar?: () => string | null
}

// 兼容旧嵌入页地址。只有已发布的视图能命中，主页自身可独立停用。
export function installViewRouter({ registry, resources, hostContext, isActive, home, getOwnerAvatar }: ViewRouterOptions): void {
  const notice = registry.notice
  const pluginsByView = new Map<string, string[]>()
  for (const plugin of hostContext.catalog.plugins) {
    for (const view of plugin.views) {
      let owners = pluginsByView.get(view)
      if (!owners) {
        owners = []
        pluginsByView.set(view, owners)
      }
      owners.push(plugin.id)
    }
  }
  const hasView = (view: string): boolean => {
    const owners = pluginsByView.get(view)
    return owners ? owners.some(isActive) : false
  }
  const embedded = VIEWS.some(hasView)
  if (!home && !embedded) return
  function route(path: string, handler: RouteHandler): void {
    registry.track(registry.routes.register({
      path,
      handler(request, response) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          sendJson(response, 405, { ok: false })
          return
        }
        return handler(request, response)
      },
    }))
  }
  const stateBridge = {
    endpoint: ROUTES.state,
    sessionEndpoint: ROUTES.session,
    routes: ROUTES,
    paths: resources.clientState().paths,
  }
  if (embedded) {
    route(DESKTOP.routes.runtime, (request, response) => {
      handleDesktopRuntimeAsset(request.method, response)
    })
  }
  if (hasView('chat')) {
    route(DESKTOP.routes.companionBundle, async (request, response) => {
      const code = hostContext.shell?.companionBundle
        ? await hostContext.shell.companionBundle()
        : (await import('../ui/companion/build.mjs')).buildCompanionBundle()
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      response.end(request.method === 'HEAD' ? undefined : code)
    })
  }
  route(DESKTOP.routes.page, (request, response) => {
    const url = new URL(request.url ?? '', 'http://127.0.0.1')
    const view = url.searchParams.get('view')
    if (view ? !VIEWS.includes(view) || !hasView(view) : !home) {
      sendJson(response, 404, { ok: false, error: 'unknown view' })
      return
    }
    let html: string
    if (!view) {
      if (!home) {
        sendJson(response, 404, { ok: false, error: 'unknown view' })
        return
      }
      html = home.render()
    } else if (view === 'abs') {
      html = absPageHtml({ notice, hostContext, routes: ROUTES, actionViews: ABS_ACTION_VIEWS })
    } else {
      html = embeddedPageHtml({
        view,
        stateBridge,
        notice,
        hostContext,
        avatarSrc: view === 'chat' ? readAssets().avatar : undefined,
        ownerAvatarSrc: view === 'chat' && getOwnerAvatar ? (getOwnerAvatar() ?? null) : undefined,
      })
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html)
  })
}

export interface ConnectionPluginOptions {
  readonly resources: { readonly paths: { readonly mcp: string } }
  readonly hostContext: DesktopHostContext
  readonly route: RegisterRoute
  readonly notice?: string
  readonly signal: AbortSignal
  onChange?(scope?: string): Promise<unknown> | unknown
}

export function connectionPlugin({ resources, hostContext, route, notice, signal, onChange }: ConnectionPluginOptions): void {
  const connections = createConnectionHandler({
    mcpFile: resources.paths.mcp,
    signal,
    desktopMcp: {
      workActive: () => hostContext.catalog?.active.includes('work.mcp') ?? false,
      changed: onChange,
      native: async () => (await import('../work/mcp.ts')).nativeServices(),
    },
    renderPage() {
      return renderDesktopDocument({
        activeId: 'mcp',
        title: '外部 MCP',
        notice,
        hostContext,
        headExtra: `<style>${readMcpCss()}</style>`,
        bodyHtml: '<main id="mcpPage"></main>',
        tailHtml: mcpTailHtml,
      })
    },
  })
  route(ROUTES.mcp, (request, response) => {
    if (isCrossSite(request)) {
      sendJson(response, 403, { ok: false, error: '拒绝跨站访问' })
      return
    }
    return connections(request, response)
  }, 'prefix')
}

export interface DiaryPluginOptions {
  readonly resources: Pick<Resources, 'paths' | 'getConfig' | 'isMigrationBusy' | 'withMigrationWrite' | 'withMigrationRead'>
  readonly runtime: {
    readonly tools: {
      register(tool: unknown, options: { when(): boolean }): unknown
    }
  }
  readonly route: RegisterRoute
}

export function diaryPlugin({ resources, runtime, route }: DiaryPluginOptions): unknown {
  const diary = createDiaryModule({ resources })
  runtime.tools.register(diary.tool, { when: () => resources.getConfig().diary?.enabled !== false })
  route(ROUTES.diary, async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { ok: false })
      return
    }
    const result = await handleDiaryRequest({ service: diary.service, url: request.url })
    sendJson(response, result.status, result.body)
  })
  return diary
}

export interface SocialPluginOptions {
  readonly resources: Pick<Resources, 'paths' | 'spec' | 'limits'>
  readonly runtime: SocialRuntime
  readonly route: RegisterRoute
  track(dispose: () => unknown): unknown
}

export async function socialPlugin({ resources, runtime, route, track }: SocialPluginOptions): Promise<{
  readonly social: unknown
  readonly bridge: unknown
  readonly pump: unknown
}> {
  const peers = await createPeerBindings({ file: resources.paths.socialPeerBindings, syncDirectory: platform.syncDirectory })
  track(() => peers.close?.())
  const social = await createSocialService({
    paths: resources.paths,
    limits: resources.spec.SOCIAL.limits,
    peers,
    syncDirectory: platform.syncDirectory,
  })
  track(() => social.close())
  const tools = await installSocialTools(runtime, { resources, social, peers })
  track(() => tools?.close?.())
  route(ROUTES.social, createSocialHttpHandler({
    service: social,
    bridge: tools?.bridge,
    pump: tools?.pump,
    maxBodyBytes: resources.limits.jsonBodyBytes,
  }))
  return { social, bridge: tools?.bridge, pump: tools?.pump }
}

export interface AbsPluginOptions {
  readonly resources: {
    readonly paths: {
      readonly abs: string
      readonly absActivityDatabase: string
    }
    readonly limits: { readonly jsonBodyBytes: number }
    getConfig(): { readonly abs?: unknown }
  } & AbsHttpResourcesPort
  readonly runtime: {
    on(event: string, listener: (...args: unknown[]) => void): () => void
  }
  readonly route: RegisterRoute
  track(dispose: () => unknown): unknown
  readonly ready: Promise<unknown>
}

interface AbsServiceLike extends AbsHttpServicePort, AbsActivitiesServicePort {
  flush(): Promise<unknown>
  close(): Promise<unknown>
  start(): unknown
}

export async function absPlugin({ resources, runtime, route, track, ready }: AbsPluginOptions): Promise<{
  readonly service: AbsServiceLike
  readonly ready: Promise<void>
}> {
  const maxBodyBytes = resources.limits.jsonBodyBytes
  const store = await createAbsStore({ directory: resources.paths.abs, syncDirectory: platform.syncDirectory })
  let service: AbsServiceLike | undefined
  track(() => (service ? undefined : store.close()))
  const activityStore = createAbsActivityRepository({ dbPath: resources.paths.absActivityDatabase, DatabaseSync })
  track(() => (service ? undefined : activityStore.close()))
  const host = createDesktopAbsHost({ chat: runtime, resources })
  runtime.on('owner/message', () => host.recordOwnerMessage())
  const activeService = await createAbsService({ store, activityStore, host, getConfig: () => resources.getConfig().abs })
  service = activeService
  let closed = false
  track(async () => {
    closed = true
    await activeService.flush()
    await activeService.close()
  })
  route(ROUTES.abs, createAbsHttpHandler({ service: activeService, resources, maxBodyBytes }))
  route(ROUTES.absActivities, createAbsActivitiesHttpHandler({ service: activeService, maxBodyBytes }))
  return { service: activeService, ready: ready.then(() => { if (!closed) activeService.start() }) }
}
