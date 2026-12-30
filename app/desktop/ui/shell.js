/**
 * 桌面端统一 Apple macOS 窗口外壳 HTML 渲染（纯模板，不处理 HTTP 请求）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ASSETS, DESKTOP } from '../../../core/contracts/spec.js'
import { workWindow } from '../work/manifest.js'
import { hostI18n, hostLocale, isPluginActive, isViewActive, MENU_ICONS, renderNavItems, renderSidebarGroups } from '../nav.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')

let cachedAvatar = null
export function readAvatarSrc() {
  if (cachedAvatar !== null) return cachedAvatar
  try {
    const assets = JSON.parse(readFileSync(join(root, ASSETS.file), 'utf8'))
    cachedAvatar = typeof assets.avatar === 'string' ? assets.avatar : ''
  } catch {
    cachedAvatar = ''
  }
  return cachedAvatar
}

export function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function safeJsonScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

export function desktopUiHeadTags() {
  const r = DESKTOP.routes
  return `<link rel="stylesheet" href="${r.uiTokens}"/>\n<link rel="stylesheet" href="${r.uiComponentsCss}"/>\n<script src="${r.uiComponentsJs}" defer></script>\n<script src="${r.uiSettingsJs}" defer></script>`
}

export function renderDesktopToolbar({ activeId, hostContext, title = '', notice = '', rightExtra = '' } = {}) {
  const { t } = hostI18n(hostContext)
  const safeNotice = escapeHtml(notice)
  const navItems = renderNavItems(activeId, hostContext)
  const safeTitle = escapeHtml(title)
  return `<header id="desktop-access-notice" class="cf-toolbar"><div class="cf-toolbar-left">${isViewActive(hostContext, 'home') ? `<a class="desktop-back" href="${DESKTOP.routes.page}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5"/></svg><span>${t('companion.nav.homeShort')}</span></a>` : ''}${safeTitle ? `<span class="cf-toolbar-title">${safeTitle}</span>` : ''}<nav class="desktop-nav" aria-label="${t('companion.nav.quickSwitch')}">${navItems}</nav></div><div class="desktop-right">${rightExtra}<details class="desktop-notice-wrap"><summary title="${safeNotice}"><span class="desktop-notice-dot" aria-hidden="true"></span><span>${escapeHtml(hostContext?.shell?.noticeLabel || t('companion.nav.fullAccess'))}</span></summary><div class="desktop-notice-pop" role="note">${safeNotice}</div></details></div></header>`
}

export function renderDesktopSidebar({ activeId, hostContext, railOnly = false } = {}) {
  const { t } = hostI18n(hostContext)
  const avatar = readAvatarSrc()
  const avatarImg = avatar
    ? `<img src="${avatar}" width="22" height="22" alt=""/>`
    : `<span class="cf-page-switch-fallback" aria-hidden="true">🐟</span>`
  const workLabel = escapeHtml(t('nav.work'))
  const companionLabel = escapeHtml(t('nav.companion'))
  const tasksLabel = escapeHtml(t('nav.scheduledTasks'))
  const workEnabled = hostContext?.catalog?.active.includes(workWindow.id)
  const workBtn = workEnabled
    ? `<button type="button" class="rail-btn" data-open-work="${escapeHtml(activeId || 'home')}"${hostContext.shell?.webview2 ? ' data-webview2' : ''} title="${workLabel}" aria-label="${workLabel}" hidden>${MENU_ICONS.work}</button>`
    : ''
  const onTasks = activeId === DESKTOP.scheduledTasks.view
  const canOpenChat = activeId !== 'chat' && isViewActive(hostContext, 'chat')
  const companionHref = canOpenChat
    ? `${DESKTOP.routes.page}?view=chat`
    : (isViewActive(hostContext, 'home') ? DESKTOP.routes.page : DESKTOP.routes.plugins)
  const companion = onTasks
    ? `<a class="rail-btn" href="${companionHref}" data-rail-nav="companion" title="${companionLabel}" aria-label="${companionLabel}">${avatarImg}</a>`
    : canOpenChat
      ? `<a class="rail-btn is-active" aria-current="page" href="${DESKTOP.routes.page}?view=chat" title="${companionLabel}" aria-label="${companionLabel}">${avatarImg}</a>`
      : `<button type="button" class="rail-btn is-active" aria-current="page" title="${companionLabel}" aria-label="${companionLabel}">${avatarImg}</button>`
  const tasksBtn = onTasks
    ? `<button type="button" class="rail-btn is-active" aria-current="page" data-rail-nav="scheduled-tasks" title="${tasksLabel}" aria-label="${tasksLabel}">${MENU_ICONS.scheduledTasks}</button>`
    : `<a class="rail-btn" href="${DESKTOP.routes.scheduledTasksPage}" data-rail-nav="scheduled-tasks" title="${tasksLabel}" aria-label="${tasksLabel}">${MENU_ICONS.scheduledTasks}</a>`
  const switcher = `<nav class="page-switch" aria-label="${escapeHtml(t('nav.switchPage'))}">${workBtn}${companion}${tasksBtn}</nav>`
  const active = id => isPluginActive(hostContext, id)
  const settingsMeta = {
    workActive: Boolean(workEnabled),
    locale: hostLocale(hostContext),
    localePref: hostContext?.localeState?.().locale || 'system',
    sleepDescription: hostContext?.shell?.sleepDescription || '',
    active: {
      state: active('companion.state'),
      preferences: active('desktop.preferences'),
      proactive: active('companion.proactive'),
      diary: active('companion.diary'),
      skills: active('companion.skills'),
      perception: active('companion.perception'),
      memory: active('companion.memory'),
      voice: active('companion.voice'),
      migration: active('desktop.migration'),
      models: active('connections.models'),
      mcp: active('connections.mcp'),
      cua: active('connections.cua'),
    },
  }
  const rail = `<div class="activity-rail" aria-label="${escapeHtml(t('sidebar.rail'))}">${switcher}<span class="rail-sep" aria-hidden="true"></span><div class="rail-tools"></div><div class="rail-bottom" data-cf-settings-meta="${escapeHtml(JSON.stringify(settingsMeta))}"></div></div>`
  if (railOnly) {
    return `<aside class="cf-sidebar is-rail-only" aria-label="${escapeHtml(t('companion.nav.desktopNav'))}">${rail}</aside>`
  }
  return `<aside class="cf-sidebar" aria-label="${escapeHtml(t('companion.nav.desktopNav'))}">${rail}<div class="sidebar-pane">${renderSidebarGroups(activeId, hostContext)}</div></aside>`
}

export function renderDesktopWindow({ activeId, title = '', notice = '', hostContext, rightExtra = '', bodyHtml = '' } = {}) {
  return `<div class="cf-window">${renderDesktopSidebar({ activeId, hostContext })}<div class="cf-main">${renderDesktopToolbar({ activeId, hostContext, title, notice, rightExtra })}${bodyHtml}</div></div>`
}

export function renderDesktopDocument({
  activeId,
  title = '',
  documentTitle,
  lang,
  notice = '',
  hostContext,
  rightExtra = '',
  headExtra = '',
  bodyClass = '',
  chrome = true,
  bodyHtml = '',
  tailHtml = '',
} = {}) {
  const { t } = hostI18n(hostContext)
  const locale = lang || hostLocale(hostContext)
  const resolvedTitle = documentTitle !== undefined
    ? documentTitle
    : (title ? t('companion.pageTitle', { title }) : t('companion.appName'))
  const classes = bodyClass ? `cf-app-body ${bodyClass}` : 'cf-app-body'
  const content = chrome ? renderDesktopWindow({ activeId, title, notice, hostContext, rightExtra, bodyHtml }) : bodyHtml
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(resolvedTitle)}</title>
${desktopUiHeadTags()}
${headExtra}
</head>
<body class="${classes}">
${content}
${tailHtml}
</body>
</html>`
}
