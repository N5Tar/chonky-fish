/**
 * 桌面端定时任务管理页（/desktop/scheduled-tasks）。
 * 页面本身不含 HTTP 写接口；仅在 desktop.scheduled-tasks 已启用且具有 schedule.manage 权限时
 * 暴露 revision 给受信任主框架原生桥接使用。
 */
import { DESKTOP, LIMITS, ROUTES } from '../../../core/contracts/spec.ts'
import { hostI18n, hostLocale, isPluginActive, type PageCatalog, type PageHostContext } from '../nav.ts'
import { granted, type PluginCatalog } from '../modules/scheduled-tasks.ts'
import { escapeHtml, readAvatarSrc, renderDesktopDocument, renderDesktopSidebar, safeJsonScript } from './ui-shell.ts'

export interface ScheduledTasksPageOptions {
  hostContext?: PageHostContext | null
  catalog?: PageCatalog | null
}

const policy = DESKTOP.scheduledTasks
const HEAD_EXTRA = `<script src="${DESKTOP.routes.uiScheduledTasksJs}" defer></script>`
const STATIC_LIMITS = Object.freeze({
  requestBytes: policy.requestBytes,
  requestIdChars: policy.requestIdChars,
  maxItems: LIMITS.schedule.maxItems,
  maxTitleChars: LIMITS.schedule.maxTitleChars,
  maxPromptChars: LIMITS.schedule.maxPromptChars,
  maxRunRecords: LIMITS.schedule.maxRunRecords,
})
const STATIC_ROUTES = Object.freeze({
  plugins: DESKTOP.routes.plugins,
  schedule: ROUTES.schedule,
  chat: DESKTOP.routes.chat,
  chatPage: `${DESKTOP.routes.page}?view=chat`,
  state: ROUTES.state,
})

function isGrantCatalog(catalog: PageCatalog): catalog is PluginCatalog {
  return typeof catalog.revision === 'string' &&
    Array.isArray(catalog.active) &&
    Array.isArray(catalog.plugins) &&
    catalog.plugins.every(plugin => Array.isArray(plugin.requires) && Array.isArray(plugin.permissions))
}

export function scheduledTasksPageHtml({ hostContext, catalog }: ScheduledTasksPageOptions = {}): string {
  const effectiveCatalog = catalog || hostContext?.catalog || null
  const { t } = hostI18n(hostContext)
  const locale = hostLocale(hostContext)
  const manageEntry = effectiveCatalog?.plugins?.find(plugin => plugin.id === policy.pluginId) || null
  const manageActive = Boolean(
    effectiveCatalog &&
    isGrantCatalog(effectiveCatalog) &&
    granted(effectiveCatalog, policy.pluginId) &&
    manageEntry?.permissions?.includes('schedule.manage'),
  )
  const managePendingRestart = Boolean(manageEntry?.pendingRestart)
  const scheduleActive = isPluginActive(hostContext, 'companion.schedule')
  const chatActive = isPluginActive(hostContext, 'companion.chat')
  const stateActive = isPluginActive(hostContext, 'companion.state')
  const workActive = isPluginActive(hostContext, 'work.workspace')

  const clientConfig = {
    locale,
    webview2: Boolean(hostContext?.shell?.webview2),
    command: policy.command,
    reply: policy.reply,
    actions: policy.actions,
    limits: STATIC_LIMITS,
    manageActive,
    managePendingRestart,
    manageEnabled: Boolean(manageEntry?.enabled),
    scheduleActive,
    chatActive,
    stateActive,
    workActive,
    avatarSrc: readAvatarSrc(),
    routes: STATIC_ROUTES,
    ...(manageActive && effectiveCatalog?.revision ? { revision: effectiveCatalog.revision } : {}),
  }

  return renderDesktopDocument({
    documentTitle: t('companion.pageTitle', { title: t('scheduledTasks.pageTitle') }),
    lang: locale,
    hostContext,
    headExtra: HEAD_EXTRA,
    bodyClass: 'st-app-body',
    chrome: false,
    bodyHtml: `<div class="cf-window st-window">
  ${renderDesktopSidebar({ activeId: policy.view, hostContext, railOnly: true })}
  <main id="scheduled-tasks-root" class="st-root" data-mobile-pane="list" aria-label="${escapeHtml(t('scheduledTasks.heading'))}">
    <div class="st-boot-state">${escapeHtml(t('scheduledTasks.loading'))}</div>
  </main>
</div>`,
    tailHtml: `<script>window.__CHONKYFISH_SCHEDULED_TASKS__ = ${safeJsonScript(clientConfig)};</script>`,
  })
}
