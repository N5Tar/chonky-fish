import { platform } from '../../shared/platform/index.js'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createDiaryModule } from '../../shared/storage/diary.js'
import { handleDiaryRequest } from '../../shared/adapters/diary/http.js'
import { createPeerBindings, createSocialService } from '../../shared/storage/social/index.js'
import { createSocialHttpHandler } from '../../shared/adapters/social/http.js'
import { createAbsStore } from '../../shared/storage/abs/store.js'
import { createAbsService } from '../../../core/modules/abs/service.js'
import { createAbsActivityRepository } from '../../shared/storage/abs/sqlite.js'
import { createAbsActivitiesHttpHandler, createAbsHttpHandler } from '../../shared/adapters/abs/http.js'
import { loopbackRejection } from '../fish-runtime.js'
import { mcpRoutes } from './mcp-routes.js'
import { mountMcpPanel, petMcpRequest } from '../ui/mcp-panel.js'
import { createConnectionHandler } from '../../shared/connections/http.js'
import { createDesktopAbsHost } from '../abs-host.js'
import { absPageHtml } from '../abs-page.js'
import { renderDesktopDocument } from '../ui/shell.js'
import { homePageHtml } from '../home-page.js'
import { embeddedPageHtml } from '../embedded-page.js'

import { ABS_ACTION_VIEWS, ASSETS, DESKTOP, ROUTES } from '../../../core/contracts/spec.js'
import { VIEWS } from '../nav.js'
import { install as installSocialTools } from './social-tools.js'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
let cachedAssets = null
function readAssets() {
  if (!cachedAssets) {
    cachedAssets = JSON.parse(readFileSync(join(root, ASSETS.file), 'utf8'))
  }
  return cachedAssets
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

export function homePlugin({ notice, hostContext }) {
  return { render: () => homePageHtml({ notice, avatarSrc: readAssets().avatar, petSrc: readAssets().poses.idle, hostContext }) }
}

// 兼容旧嵌入页地址。只有已发布的视图能命中，主页自身可独立停用。
export function installViewRouter({ registry, resources, hostContext, isActive, home }) {
  const notice = registry.notice
  const hasView = view => hostContext.catalog.plugins.some(p => p.views.includes(view) && isActive(p.id))
  const embedded = VIEWS.some(hasView)
  if (!home && !embedded) return
  function route(path, handler) {
    registry.track(registry.routes.register({ path, handler(request, response) {
      if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { ok: false })
      return handler(request, response)
    } }))
  }
  const stateBridge = {
    endpoint: ROUTES.state,
    sessionEndpoint: ROUTES.session,
    routes: ROUTES,
    paths: resources.clientState().paths,
  }
  if (embedded) route(DESKTOP.routes.runtime, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    response.end(request.method === 'HEAD' ? undefined : readFileSync(join(here, '../ui/sections/runtime.js')))
  })
  if (hasView('chat')) route(DESKTOP.routes.companionBundle, async (request, response) => {
    const code = hostContext.shell?.companionBundle
      ? await hostContext.shell.companionBundle()
      : (await import('../ui/companion/build.mjs')).buildCompanionBundle()
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' })
    response.end(request.method === 'HEAD' ? undefined : code)
  })
  route(DESKTOP.routes.page, (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const view = url.searchParams.get('view')
    if (view ? !VIEWS.includes(view) || !hasView(view) : !home) {
      return sendJson(response, 404, { ok: false, error: 'unknown view' })
    }
    let html
    if (!view) html = home.render()
    else if (view === 'abs') html = absPageHtml({ notice, hostContext, routes: ROUTES, actionViews: ABS_ACTION_VIEWS })
    else html = embeddedPageHtml({ view, stateBridge, notice, hostContext,
      avatarSrc: view === 'chat' ? readAssets().avatar : undefined })
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html)
  })
}

export function connectionPlugin({ resources, hostContext, route, notice, kind, signal, onChange }) {
  const back = hostContext.catalog.plugins.some(p => p.id === 'desktop.home' && p.status === 'active') ? DESKTOP.routes.page : DESKTOP.routes.plugins
  const connections = createConnectionHandler({
    mcpFile: resources.paths.mcp,
    signal,
    desktopMcp: kind === 'mcp' ? {
      workActive: () => hostContext.catalog.active.includes('work.mcp'),
      changed: onChange,
      native: async () => (await import('../work/mcp.js')).nativeServices(),
    } : undefined,
    renderPage(pageKind) {
      if (pageKind === 'mcp') {
        return renderDesktopDocument({ activeId: pageKind, title: '外部 MCP', notice, hostContext,
          headExtra: '<style>' + readFileSync(join(here, '../ui/mcp-panel.css'), 'utf8') + '</style>',
          bodyHtml: '<main id="mcpPage"></main>',
          tailHtml: `<script>(${mountMcpPanel})(document.getElementById('mcpPage'), (${petMcpRequest})(${JSON.stringify(mcpRoutes)}))()</script>`,
        })
      }
    },
  })
  route(ROUTES[kind], (request, response) => {
    if (kind === 'mcp' && (loopbackRejection(request) || request.headers?.origin === 'null' ||
      (request.headers?.origin && new URL(request.headers.origin).host !== request.headers.host))) {
      return sendJson(response, 403, { ok: false, error: '拒绝跨站访问' })
    }
    return connections(request, response)
  }, 'prefix')
}

export function diaryPlugin({ resources, runtime, route }) {
  const diary = createDiaryModule({ resources })
  runtime.tools.register(diary.tool, { when: () => resources.getConfig().diary?.enabled !== false })
  route(ROUTES.diary, async (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { ok: false })
    const result = await handleDiaryRequest({ service: diary.service, url: request.url })
    sendJson(response, result.status, result.body)
  })
  return diary
}

export async function socialPlugin({ resources, runtime, route, track }) {
  const peers = await createPeerBindings({ file: resources.paths.socialPeerBindings, syncDirectory: platform.syncDirectory })
  track(() => peers.close?.())
  const social = await createSocialService({
    paths: resources.paths, limits: resources.spec.SOCIAL.limits, peers, syncDirectory: platform.syncDirectory,
  })
  track(() => social.close())
  const tools = await installSocialTools(runtime, { resources, social, peers })
  track(() => tools?.close?.())
  route(ROUTES.social, createSocialHttpHandler({
    service: social, bridge: tools?.bridge, pump: tools?.pump, maxBodyBytes: resources.limits.jsonBodyBytes,
  }))
  return { social, bridge: tools?.bridge, pump: tools?.pump }
}

export async function absPlugin({ resources, runtime, route, track, ready }) {
  const maxBodyBytes = resources.limits.jsonBodyBytes
  const store = await createAbsStore({ directory: resources.paths.abs, syncDirectory: platform.syncDirectory })
  let service
  track(() => service ? undefined : store.close())
  const activityStore = createAbsActivityRepository({ dbPath: resources.paths.absActivityDatabase, DatabaseSync })
  track(() => service ? undefined : activityStore.close())
  const host = createDesktopAbsHost({ chat: runtime, resources })
  runtime.on('owner/message', () => host.recordOwnerMessage())
  service = await createAbsService({ store, activityStore, host, getConfig: () => resources.getConfig().abs })
  let closed = false
  track(async () => {
    closed = true
    await service.flush()
    await service.close()
  })
  route(ROUTES.abs, createAbsHttpHandler({ service, resources, maxBodyBytes }))
  route(ROUTES.absActivities, createAbsActivitiesHttpHandler({ service, maxBodyBytes }))
  return { service, ready: ready.then(() => { if (!closed) service.start() }) }
}
