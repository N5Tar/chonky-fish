/**
 * 桌面端定时任务管理页（/desktop/scheduled-tasks）。
 * 页面本身不含 HTTP 写接口；仅在 desktop.scheduled-tasks 已启用且具有 schedule.manage 权限时
 * 暴露 revision 给受信任主框架原生桥接使用。
 */
import { DESKTOP, LIMITS, ROUTES } from '../../../core/contracts/spec.js'
import { hostI18n, hostLocale, isPluginActive } from '../nav.js'
import { granted } from '../modules/scheduled-tasks.js'
import { escapeHtml, readAvatarSrc, renderDesktopDocument, renderDesktopSidebar, safeJsonScript } from '../ui/shell.js'

export function scheduledTasksPageHtml({ hostContext, catalog } = {}) {
  const effectiveCatalog = catalog || hostContext?.catalog || null
  const { t } = hostI18n(hostContext)
  const locale = hostLocale(hostContext)
  const policy = DESKTOP.scheduledTasks
  const manageEntry = effectiveCatalog?.plugins?.find(plugin => plugin.id === policy.pluginId) || null
  const manageActive = Boolean(
    effectiveCatalog &&
    granted(effectiveCatalog, policy.pluginId) &&
    manageEntry?.permissions?.includes('schedule.manage')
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
    limits: {
      requestBytes: policy.requestBytes,
      requestIdChars: policy.requestIdChars,
      maxItems: LIMITS.schedule.maxItems,
      maxTitleChars: LIMITS.schedule.maxTitleChars,
      maxPromptChars: LIMITS.schedule.maxPromptChars,
      maxRunRecords: LIMITS.schedule.maxRunRecords,
    },
    manageActive,
    managePendingRestart,
    manageEnabled: Boolean(manageEntry?.enabled),
    scheduleActive,
    chatActive,
    stateActive,
    workActive,
    avatarSrc: readAvatarSrc(),
    routes: {
      plugins: DESKTOP.routes.plugins,
      schedule: ROUTES.schedule,
      chat: DESKTOP.routes.chat,
      chatPage: `${DESKTOP.routes.page}?view=chat`,
      state: ROUTES.state,
    },
    ...(manageActive && effectiveCatalog?.revision ? { revision: effectiveCatalog.revision } : {}),
  }

  return renderDesktopDocument({
    documentTitle: t('companion.pageTitle', { title: t('scheduledTasks.pageTitle') }),
    lang: locale,
    hostContext,
    headExtra: `<script src="${DESKTOP.routes.uiScheduledTasksJs}" defer></script>`,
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
