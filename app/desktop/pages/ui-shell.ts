/**
 * 桌面端统一 Apple macOS 窗口外壳 HTML 渲染（纯模板，不处理 HTTP 请求）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ASSETS, DESKTOP } from '../../../core/contracts/spec.ts'
import { workWindow } from '../work/manifest.ts'
import { hostI18n, hostLocale, isPluginActive, isViewActive, renderNavItems, renderSidebarGroups } from '../nav.ts'
import { FULL_ACCESS_NOTICE } from '../pi-host.ts'
import { renderActivityRail } from '../ui/rail.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')

export interface DesktopHostContext {
  readonly catalog?: {
    readonly active: readonly string[]
    readonly plugins?: readonly { readonly id: string; readonly views?: readonly string[] }[]
  }
  readonly localeState?: () => { readonly locale?: string; readonly resolvedLocale?: string }
  readonly shell?: {
    readonly noticeLabel?: string
    readonly noticeLabelEn?: string
    readonly notice?: string
    readonly noticeEn?: string
    readonly webview2?: boolean
    readonly sleepDescription?: string
  }
}

export interface DesktopToolbarOptions {
  activeId?: string
  hostContext?: DesktopHostContext | null
  title?: string
  notice?: string
  rightExtra?: string
}

export interface DesktopSidebarOptions {
  activeId?: string
  hostContext?: DesktopHostContext | null
  railOnly?: boolean
}

export interface DesktopWindowOptions extends DesktopToolbarOptions {
  bodyHtml?: string
}

export interface DesktopDocumentOptions extends DesktopWindowOptions {
  documentTitle?: string
  lang?: string
  headExtra?: string
  bodyClass?: string
  chrome?: boolean
  tailHtml?: string
}

const UI_HEAD_TAGS = `<link rel="stylesheet" href="${DESKTOP.routes.uiTokens}"/>\n<link rel="stylesheet" href="${DESKTOP.routes.uiComponentsCss}"/>\n<script src="${DESKTOP.routes.uiComponentsJs}" defer></script>\n<script src="${DESKTOP.routes.uiSettingsJs}" defer></script>`

const HTML_ESCAPE_TEST = /[&<>"]/
const SCRIPT_ESCAPE_TEST = /[<>&]/

let cachedAvatar: string | null = null
export function readAvatarSrc(): string {
  if (cachedAvatar !== null) return cachedAvatar
  try {
    const assets: unknown = JSON.parse(readFileSync(join(root, ASSETS.file), 'utf8'))
    cachedAvatar = assets && typeof assets === 'object' && 'avatar' in assets && typeof assets.avatar === 'string'
      ? assets.avatar
      : ''
  } catch {
    cachedAvatar = ''
  }
  return cachedAvatar
}

export function escapeHtml(text: unknown): string {
  const value = String(text || '')
  if (!HTML_ESCAPE_TEST.test(value)) return value
  let out = ''
  let last = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    let rep = ''
    if (code === 38) rep = '&amp;'
    else if (code === 60) rep = '&lt;'
    else if (code === 62) rep = '&gt;'
    else if (code === 34) rep = '&quot;'
    else continue
    out += value.slice(last, i) + rep
    last = i + 1
  }
  return out + value.slice(last)
}

export function safeJsonScript(value: unknown): string {
  const json = JSON.stringify(value)
  if (!SCRIPT_ESCAPE_TEST.test(json)) return json
  let out = ''
  let last = 0
  for (let i = 0; i < json.length; i += 1) {
    const code = json.charCodeAt(i)
    let rep = ''
    if (code === 60) rep = '\\u003c'
    else if (code === 62) rep = '\\u003e'
    else if (code === 38) rep = '\\u0026'
    else continue
    out += json.slice(last, i) + rep
    last = i + 1
  }
  return out + json.slice(last)
}

export function desktopUiHeadTags(): string {
  return UI_HEAD_TAGS
}

export function renderDesktopToolbar({ activeId, hostContext, title = '', notice = '', rightExtra = '' }: DesktopToolbarOptions = {}): string {
  const { t, locale } = hostI18n(hostContext)
  const shell = hostContext?.shell
  const rawNotice = notice === FULL_ACCESS_NOTICE
    ? t('companion.nav.fullAccessNotice')
    : locale === 'en' && notice && notice === shell?.notice && shell?.noticeEn
      ? shell.noticeEn
      : notice
  const safeNotice = escapeHtml(rawNotice)
  const safeTitle = escapeHtml(title)
  const homeLink = isViewActive(hostContext, 'home')
    ? `<a class="desktop-back" href="${DESKTOP.routes.page}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5"/></svg><span>${t('companion.nav.homeShort')}</span></a>`
    : ''
  const titleEl = safeTitle ? `<span class="cf-toolbar-title">${safeTitle}</span>` : ''
  const rawNoticeLabel = (locale === 'en' ? shell?.noticeLabelEn || shell?.noticeLabel : shell?.noticeLabel) || t('companion.nav.fullAccess')
  const noticeLabel = escapeHtml(rawNoticeLabel)
  return `<header id="desktop-access-notice" class="cf-toolbar"><div class="cf-toolbar-left">${homeLink}${titleEl}<nav class="desktop-nav" aria-label="${t('companion.nav.quickSwitch')}">${renderNavItems(activeId, hostContext)}</nav></div><div class="desktop-right">${rightExtra}<details class="desktop-notice-wrap"><summary title="${safeNotice}"><span class="desktop-notice-dot" aria-hidden="true"></span><span>${noticeLabel}</span></summary><div class="desktop-notice-pop" role="note">${safeNotice}</div></details></div></header>`
}

export function renderDesktopSidebar({ activeId, hostContext, railOnly = false }: DesktopSidebarOptions = {}): string {
  const { t } = hostI18n(hostContext)
  const avatar = readAvatarSrc()
  const workEnabled = Boolean(hostContext?.catalog?.active.includes(workWindow.id))
  const onTasks = activeId === DESKTOP.scheduledTasks.view
  const canOpenChat = activeId !== 'chat' && isViewActive(hostContext, 'chat')
  const companionChatHref = `${DESKTOP.routes.page}?view=chat`
  const companionHref = canOpenChat
    ? companionChatHref
    : (isViewActive(hostContext, 'home') ? DESKTOP.routes.page : DESKTOP.routes.plugins)
  const active = (id: string): boolean => isPluginActive(hostContext, id)
  const settingsMeta = {
    workActive: workEnabled,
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
  const rail = renderActivityRail({
    mode: 'shell',
    activeModule: onTasks ? 'scheduledTasks' : 'companion',
    sourceView: activeId || 'home',
    workEnabled,
    webview2: Boolean(hostContext?.shell?.webview2),
    avatarSrc: avatar,
    companionHref,
    companionChatHref,
    canOpenChat,
    tasksHref: DESKTOP.routes.scheduledTasksPage,
    labels: {
      rail: t('sidebar.rail'),
      switchPage: t('nav.switchPage'),
      work: t('nav.work'),
      companion: t('nav.companion'),
      scheduledTasks: t('nav.scheduledTasks'),
      monitor: t('nav.monitor'),
    },
    bottomAttrs: ` data-cf-settings-meta="${escapeHtml(JSON.stringify(settingsMeta))}"`,
  })
  const navLabel = escapeHtml(t('companion.nav.desktopNav'))
  return railOnly
    ? `<aside class="cf-sidebar is-rail-only" aria-label="${navLabel}">${rail}</aside>`
    : `<aside class="cf-sidebar" aria-label="${navLabel}">${rail}<div class="sidebar-pane">${renderSidebarGroups(activeId, hostContext)}</div></aside>`
}

export function renderDesktopWindow({ activeId, title = '', notice = '', hostContext, rightExtra = '', bodyHtml = '' }: DesktopWindowOptions = {}): string {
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
}: DesktopDocumentOptions = {}): string {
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
${UI_HEAD_TAGS}
${headExtra}
</head>
<body class="${classes}">
${content}
${tailHtml}
</body>
</html>`
}
