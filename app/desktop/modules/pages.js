/** 桌面 UI 静态资源由宿主注册，独立页面由所属插件逐一注册。 */
import { DESKTOP } from '../../../core/contracts/spec.js'
import { FULL_ACCESS_NOTICE } from '../pi-host.js'
import { schedulePageHtml } from '../pages/schedule-page.js'
import { scheduledTasksPageHtml } from '../pages/scheduled-tasks-page.js'
import { skillsPageHtml } from '../pages/skills-page.js'
import { settingsPageHtml } from '../pages/settings-page.js'
import { pluginsPageHtml } from '../plugins-page.js'
import { uiKitPageHtml } from '../ui/kit-page.js'
import { handleDesktopUiAsset } from '../ui/assets.js'

export { schedulePageHtml, scheduledTasksPageHtml, skillsPageHtml, settingsPageHtml, uiKitPageHtml }

function registerHtmlRoute(runtime, path, renderHtml) {
  return runtime.routes.register({
    kind: 'exact',
    path,
    handler(request, response) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, {
          'content-type': 'application/json; charset=utf-8',
          'allow': 'GET, HEAD',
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

function registerUiAssetRoute(runtime, path) {
  return runtime.routes.register({
    kind: 'exact',
    path,
    handler(request, response) {
      handleDesktopUiAsset(path, request.method, response)
    },
  })
}

const pages = new Map([
  ['schedule', [DESKTOP.routes.schedulePage, schedulePageHtml]],
  [DESKTOP.scheduledTasks.view, [DESKTOP.routes.scheduledTasksPage, scheduledTasksPageHtml]],
  ['skills', [DESKTOP.routes.skillsPage, skillsPageHtml]],
  ['preferences', [DESKTOP.routes.settingsPage, settingsPageHtml]],
  ['ui-kit', [DESKTOP.routes.uiKitPage, uiKitPageHtml]],
  ['plugins', [DESKTOP.routes.plugins, pluginsPageHtml]],
])

export function installPage(runtime, context, view) {
  const registration = pages.get(view)
  if (!registration) throw new Error(`未知的桌面独立页：${view}`)
  const [path, render] = registration
  const notice = runtime.notice || context?.notice || FULL_ACCESS_NOTICE
  const hostContext = context?.hostContext || {}
  const disposers = [registerHtmlRoute(runtime, path, () => render({ notice, hostContext, catalog: hostContext.catalog }))]
  if (view === DESKTOP.scheduledTasks.view) {
    disposers.push(runtime.routes.register({
      kind: 'exact',
      path: DESKTOP.routes.uiScheduledTasksJs,
      async handler(request, response) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { allow: 'GET, HEAD' })
          response.end()
          return
        }
        try {
          const bundle = hostContext?.shell?.scheduledTasksBundle
          const code = bundle
            ? await bundle()
            : (await import('../ui/scheduled-tasks/build.mjs')).buildScheduledTasksBundle()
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
          response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'SCHEDULED_TASKS_BUNDLE_UNAVAILABLE' }))
        }
      },
    }))
  }
  return {
    close() {
      while (disposers.length) disposers.pop()()
    },
  }
}

export function installUiAssets(runtime, context) {
  const disposers = []
  function close() {
    while (disposers.length) disposers.pop()()
  }
  try {
    for (const path of [DESKTOP.routes.uiTokens, DESKTOP.routes.uiComponentsCss, DESKTOP.routes.uiComponentsJs]) {
      disposers.push(registerUiAssetRoute(runtime, path))
    }
    disposers.push(runtime.routes.register({
      kind: 'exact',
      path: DESKTOP.routes.uiSettingsJs,
      async handler(request, response) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { allow: 'GET, HEAD' })
          response.end()
          return
        }
        try {
          const bundle = context?.hostContext?.shell?.settingsBundle
          const code = bundle
            ? await bundle()
            : (await import('../ui/settings/companion-build.mjs')).buildCompanionSettingsBundle()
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
          response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'SETTINGS_BUNDLE_UNAVAILABLE' }))
        }
      },
    }))
    return { close }
  } catch (error) {
    close()
    throw error
  }
}
