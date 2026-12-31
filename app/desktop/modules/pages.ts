/** 桌面 UI 静态资源由宿主注册，独立页面由所属插件逐一注册。 */
import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { PageHostContext } from '../nav.ts'
import { FULL_ACCESS_NOTICE } from '../pi-host.ts'
import { schedulePageHtml } from '../pages/schedule-page.ts'
import { scheduledTasksPageHtml } from '../pages/scheduled-tasks-page.ts'
import { skillsPageHtml } from '../pages/skills-page.ts'
import { settingsPageHtml } from '../pages/settings-page.ts'
import { pluginsPageHtml, type PluginsPageCatalog } from '../plugins-page.ts'
import { uiKitPageHtml } from '../pages/ui-kit-page.ts'
import { handleDesktopUiAsset, type UiAssetResponse } from '../pages/ui-assets.ts'

export { schedulePageHtml, scheduledTasksPageHtml, skillsPageHtml, settingsPageHtml, uiKitPageHtml }

export interface PageRouteRequest {
  readonly method?: string
  readonly url?: string
}

export type PageRouteHandler = (request: PageRouteRequest, response: UiAssetResponse) => unknown

export interface PageRouteRegistration {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: PageRouteHandler
}

export interface PageRuntime {
  readonly notice?: string
  readonly routes: {
    register(registration: PageRouteRegistration): () => void
  }
}

export interface PageInstallContext {
  readonly notice?: string
  readonly hostContext?: PageHostContext | null
}

export interface CloseableHandle {
  close(): void
}

interface RenderPageArgs {
  notice?: string
  hostContext?: PageHostContext | null
  catalog?: PageHostContext['catalog']
}

type PageRenderer = (args: RenderPageArgs) => string

function isPluginsCatalog(catalog: PageHostContext['catalog'] | undefined): catalog is PluginsPageCatalog {
  return Boolean(
    catalog &&
    Array.isArray(catalog.active) &&
    Array.isArray(catalog.plugins) &&
    catalog.plugins.every(plugin =>
      typeof plugin.title === 'string' &&
      typeof plugin.group === 'string' &&
      typeof plugin.status === 'string' &&
      Array.isArray(plugin.requires) &&
      Array.isArray(plugin.permissions),
    ),
  )
}

function renderPluginsPage(args: RenderPageArgs): string {
  if (!isPluginsCatalog(args.catalog)) throw new Error('Invalid plugin catalog for plugins page')
  return pluginsPageHtml({ catalog: args.catalog, notice: args.notice, hostContext: args.hostContext })
}

const PAGES = new Map<string, readonly [path: string, render: PageRenderer]>([
  ['schedule', [DESKTOP.routes.schedulePage, schedulePageHtml]],
  [DESKTOP.scheduledTasks.view, [DESKTOP.routes.scheduledTasksPage, scheduledTasksPageHtml]],
  ['skills', [DESKTOP.routes.skillsPage, skillsPageHtml]],
  ['preferences', [DESKTOP.routes.settingsPage, settingsPageHtml]],
  ['ui-kit', [DESKTOP.routes.uiKitPage, uiKitPageHtml]],
  ['plugins', [DESKTOP.routes.plugins, renderPluginsPage]],
])

function registerHtmlRoute(runtime: PageRuntime, path: string, renderHtml: () => string): () => void {
  return runtime.routes.register({
    kind: 'exact',
    path,
    handler(request, response) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, {
          'content-type': 'application/json; charset=utf-8',
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
        })
        response.end(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED' }))
        return
      }
      const html = renderHtml()
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      response.end(request.method === 'HEAD' ? undefined : html)
    },
  })
}

function registerUiAssetRoute(runtime: PageRuntime, path: string): () => void {
  return runtime.routes.register({
    kind: 'exact',
    path,
    handler(request, response) {
      handleDesktopUiAsset(path, request.method, response)
    },
  })
}

function registerBundleRoute(
  runtime: PageRuntime,
  path: string,
  getBundle: (() => string | Promise<string>) | undefined,
  loadFallback: () => string | Promise<string>,
  errorCode: string,
): () => void {
  const errorBody = JSON.stringify({ ok: false, error: errorCode })
  return runtime.routes.register({
    kind: 'exact',
    path,
    async handler(request, response) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      try {
        const code = getBundle ? await getBundle() : await loadFallback()
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        })
        response.end(request.method === 'HEAD' ? undefined : code)
      } catch {
        response.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(request.method === 'HEAD' ? undefined : errorBody)
      }
    },
  })
}

function createClosable(disposers: (() => void)[]): CloseableHandle {
  return {
    close() {
      while (disposers.length) disposers.pop()?.()
    },
  }
}

export function installPage(runtime: PageRuntime, context: PageInstallContext | undefined, view: string): CloseableHandle {
  const registration = PAGES.get(view)
  if (!registration) throw new Error(`未知的桌面独立页：${view}`)
  const [path, render] = registration
  const notice = runtime.notice || context?.notice || FULL_ACCESS_NOTICE
  const hostContext = context?.hostContext || {}
  const disposers: (() => void)[] = []
  const handle = createClosable(disposers)
  try {
    disposers.push(registerHtmlRoute(runtime, path, () => render({ notice, hostContext, catalog: hostContext.catalog })))
    if (view === DESKTOP.scheduledTasks.view) {
      disposers.push(registerBundleRoute(
        runtime,
        DESKTOP.routes.uiScheduledTasksJs,
        hostContext.shell?.scheduledTasksBundle,
        async () => (await import('../ui/scheduled-tasks/build.mjs')).buildScheduledTasksBundle(),
        'SCHEDULED_TASKS_BUNDLE_UNAVAILABLE',
      ))
    }
    return handle
  } catch (error) {
    handle.close()
    throw error
  }
}

export function installUiAssets(runtime: PageRuntime, context?: PageInstallContext): CloseableHandle {
  const disposers: (() => void)[] = []
  const handle = createClosable(disposers)
  try {
    for (const path of [DESKTOP.routes.uiTokens, DESKTOP.routes.uiComponentsCss, DESKTOP.routes.uiComponentsJs]) {
      disposers.push(registerUiAssetRoute(runtime, path))
    }
    disposers.push(registerBundleRoute(
      runtime,
      DESKTOP.routes.uiSettingsJs,
      context?.hostContext?.shell?.settingsBundle,
      async () => (await import('../ui/settings/companion-build.mjs')).buildCompanionSettingsBundle(),
      'SETTINGS_BUNDLE_UNAVAILABLE',
    ))
    return handle
  } catch (error) {
    handle.close()
    throw error
  }
}
