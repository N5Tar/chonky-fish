/**
 * 桌面页面的导航：主页卡片和每页顶部的快捷切换共用这一份。
 * 每项：[id, 标题, 说明, 图标, 独立页地址（可选，缺省为 /page?view=id）]
 */
import { DESKTOP, ROUTES } from '../../core/contracts/spec.ts'
import { createI18n, resolveLocale } from '../shared/i18n/index.ts'

export interface LocaleState {
  readonly locale?: string
  readonly resolvedLocale?: string
}

export interface PageCatalogPlugin {
  readonly id: string
  readonly title?: string
  readonly group?: string
  readonly version?: string
  readonly enabled?: boolean
  readonly required?: boolean
  readonly status?: string
  readonly error?: string
  readonly pendingRestart?: boolean
  readonly views?: readonly string[]
  readonly requires?: readonly string[]
  readonly permissions?: readonly string[]
  readonly includes?: readonly { readonly id: string }[]
}

export interface PageCatalog {
  readonly revision?: string
  readonly interrupted?: boolean
  readonly active: readonly string[]
  readonly plugins?: readonly PageCatalogPlugin[]
}

export interface PageShellHooks {
  readonly name?: string
  readonly webview2?: boolean
  readonly noticeLabel?: string
  readonly noticeLabelEn?: string
  readonly notice?: string
  readonly noticeEn?: string
  readonly codexNotice?: string
  readonly codexNoticeEn?: string
  readonly sleepDescription?: string
  readonly permissionLabels?: Readonly<Record<string, string | undefined>>
  readonly permissionLabelsEn?: Readonly<Record<string, string | undefined>>
  readonly settingsBundle?: () => string | Promise<string>
  readonly scheduledTasksBundle?: () => string | Promise<string>
  readonly companionBundle?: () => string | Promise<string>
}

export interface PageHostContext {
  readonly catalog?: PageCatalog
  readonly localeState?: () => LocaleState
  readonly shell?: PageShellHooks
}

export interface I18nApi {
  readonly locale: string
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string
  readonly has: (key: string) => boolean
}

export type MenuItem = readonly [
  id: string,
  title: string,
  detail: string,
  icon: string,
  href?: string,
]

export interface SidebarGroup {
  readonly label: string
  readonly ids: readonly string[]
}

const i18nCache = new Map<string, I18nApi>()
const localizedMenusCache = new Map<string, readonly MenuItem[]>()

export function hostLocale(hostContext?: PageHostContext | null): string {
  return hostContext?.localeState?.().resolvedLocale || 'zh-CN'
}

export function hostI18n(hostContext?: PageHostContext | null): I18nApi {
  const active = resolveLocale(hostLocale(hostContext), 'zh-CN')
  const cached = i18nCache.get(active)
  if (cached) return cached
  const api: I18nApi = createI18n(active)
  i18nCache.set(active, api)
  return api
}

const MENU_I18N_KEY = new Map<string, string>(Object.entries({
  chat: 'chat', wallet: 'wallet', settings: 'settings', diary: 'diary', social: 'social',
  skills: 'skills', abs: 'abs', preferences: 'preferences', models: 'models',
  mcp: 'mcp', cua: 'cua', plugins: 'plugins', 'ui-kit': 'uiKit',
}))

const GROUP_I18N_KEY = new Map<string, string>(Object.entries({
  '概览': 'companion.group.overview',
  '日常陪伴': 'companion.group.daily',
  '驱动与技能': 'companion.group.drive',
  '系统与接入': 'companion.group.system',
}))

export const MENUS: readonly MenuItem[] = [
  ['chat', '悄悄话', '和鱼鱼说话，实时对话与陪伴', 'chat'],
  ['wallet', '零花钱', '贝壳余额、小卖部与收支账本', 'wallet'],
  ['settings', '人格设定', '名字、补充人格与个人档案目录', 'settings'],
  ['diary', '日记', '鱼鱼自己写下的每日记录', 'diary'],
  ['social', '社交', '钉钉、Discord 与访客会话', 'social'],
  // 旧只读日程地址（/desktop/schedule）通过 MENUS 进入两端原生映射，仅作旧链接兼容，不加入主页、侧栏或顶栏。
  ['schedule', '日程', '', '', DESKTOP.routes.schedulePage],
  ['skills', '技能', '鱼鱼学会的技能与经验', 'skills', DESKTOP.routes.skillsPage],
  ['abs', 'ABS 实验台', '内部驱动、行动倾向与时间节律', 'abs', `${DESKTOP.routes.page}?view=abs`],
  ['preferences', '设置', '已加载功能的设置与桌面偏好', 'preferences', DESKTOP.routes.settingsPage],
  ['models', '模型', '设置 → 模型', 'models', ROUTES.modelsPage],
  ['mcp', '外部 MCP', 'Google OAuth 与自定义远程/本地工具', 'mcp', ROUTES.mcpPage],
  ['cua', '桌面操控', 'Cua 驱动状态、权限引导与工具开关', 'cua', ROUTES.cuaPage],
  ['plugins', '插件管理', '管理桌面插件、权限与运行状态', 'plugins', DESKTOP.routes.plugins],
  ['ui-kit', '组件库', 'Apple 桌面设计规范与交互组件预览', 'uikit', DESKTOP.routes.uiKitPage],
]

export const VIEWS: readonly string[] = ['chat', 'wallet', 'settings', 'diary', 'social', 'abs']
export const DEV_VIEWS: readonly string[] = ['abs', 'ui-kit']
const DEV_VIEW_SET = new Set<string>(DEV_VIEWS)
const HIDDEN_MENU_IDS = new Set<string>(['models', 'schedule'])

const SETTINGS_SECTION_ATTRS = new Map<string, string>([
  ['preferences', ' data-settings-section="general"'],
  ['mcp', ' data-settings-section="companionMcp"'],
  ['cua', ' data-settings-section="companionCua"'],
])

export function settingsSectionAttr(id: string): string {
  return SETTINGS_SECTION_ATTRS.get(id) ?? ''
}

export const SIDEBAR_GROUPS: readonly SidebarGroup[] = [
  { label: '概览', ids: ['home'] },
  { label: '日常陪伴', ids: ['chat', 'wallet', 'settings', 'diary', 'social'] },
  { label: '驱动与技能', ids: ['skills'] },
  { label: '系统与接入', ids: ['mcp', 'cua', 'plugins'] },
]

export const MENU_ICONS = Object.freeze({
  plugins: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h5a3 3 0 1 1 6 0h5v5a3 3 0 1 1 0 6v5h-5a3 3 0 1 0-6 0H4v-5a3 3 0 1 0 0-6Z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7A8.4 8.4 0 0 1 4 11.5a8.5 8.5 0 0 1 4.7-7.6A8.4 8.4 0 0 1 12.5 3h.5a8.5 8.5 0 0 1 8 8v.5Z"/></svg>',
  wallet: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10V7a3 3 0 0 1 3-3h10"/><circle cx="16.5" cy="13" r="1.2" fill="currentColor" stroke="none"/></svg>',
  settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06-1.9 1.9-.06-.06A1.65 1.65 0 0 0 16 18.4a1.65 1.65 0 0 0-1 1.52V20h-2.7v-.09A1.65 1.65 0 0 0 11 18.4a1.65 1.65 0 0 0-1.82.33l-.06.06-1.9-1.9.06-.06A1.65 1.65 0 0 0 7.6 15a1.65 1.65 0 0 0-1.52-1H6v-2.7h.09A1.65 1.65 0 0 0 7.6 10a1.65 1.65 0 0 0-.33-1.82l-.06-.06 1.9-1.9.06.06A1.65 1.65 0 0 0 11 6.6a1.65 1.65 0 0 0 1-1.52V5h2.7v.09A1.65 1.65 0 0 0 16 6.6a1.65 1.65 0 0 0 1.82-.33l.06-.06 1.9 1.9-.06.06A1.65 1.65 0 0 0 19.4 10a1.65 1.65 0 0 0 1.52 1H21v2.7h-.09A1.65 1.65 0 0 0 19.4 15Z"/></svg>',
  diary: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h11a2 2 0 0 1 2 2v16H8a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z"/><path d="M8 3v18M11 8h6M11 12h6M11 16h4"/></svg>',
  social: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="9" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="10" r="2.4"/><path d="M15.8 18.8a4.2 4.2 0 0 1 5-3.2"/></svg>',
  scheduledTasks: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  skills: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5C8 2 4 3 3 4v15c3-2 6-1 9 1 3-2 6-3 9-1V4c-3-2-6-1-9 1Z"/><path d="M12 5v15"/></svg>',
  preferences: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  abs: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l2.5-6.5 4 13L16.5 12H21"/></svg>',
  models: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.2"/><path d="M12 4v4.8M12 15.2V20M4 12h4.8M15.2 12H20"/></svg>',
  mcp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 19.5 7.3v9.4L12 21l-7.5-4.3V7.3L12 3Z"/><path d="M12 12 19.5 7.3M12 12v9M12 12 4.5 7.3"/></svg>',
  cua: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16v4"/><path d="m10.5 8 4.8 2.4-2.1.7-.7 2.1Z"/></svg>',
  uikit: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><circle cx="17" cy="17" r="3.5"/></svg>',
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/></svg>',
  work: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M8 6V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1M3 12h18M12 11v3"/></svg>',
})

const MENU_ICON_MAP = new Map<string, string>(Object.entries(MENU_ICONS))

export function menuIcon(key: string): string {
  return MENU_ICON_MAP.get(key) ?? ''
}

// 启停选择须重启后生效，页面入口只使用此刻已经加载的贡献。
export function isPluginActive(hostContext: PageHostContext | null | undefined, id: string): boolean {
  return !hostContext?.catalog || hostContext.catalog.active.includes(id)
}

export function isViewActive(hostContext: PageHostContext | null | undefined, view: string): boolean {
  const catalog = hostContext?.catalog
  if (!catalog) return true
  if (!catalog.plugins) return false
  for (const plugin of catalog.plugins) {
    if (plugin.views?.includes(view) && catalog.active.includes(plugin.id)) return true
  }
  return false
}

function activeViewSet(catalog: PageCatalog | undefined): ReadonlySet<string> | null {
  if (!catalog) return null
  const activeViews = new Set<string>()
  if (!catalog.plugins) return activeViews
  const activeIds = new Set(catalog.active)
  for (const plugin of catalog.plugins) {
    if (!activeIds.has(plugin.id) || !plugin.views) continue
    for (const view of plugin.views) activeViews.add(view)
  }
  return activeViews
}

function localizedMenus(i18n: I18nApi): readonly MenuItem[] {
  const cached = localizedMenusCache.get(i18n.locale)
  if (cached) return cached
  const rows: MenuItem[] = []
  for (const item of MENUS) {
    const [id, , , icon, href] = item
    if (HIDDEN_MENU_IDS.has(id)) continue
    const key = MENU_I18N_KEY.get(id)
    rows.push(key ? [id, i18n.t(`companion.menu.${key}.title`), i18n.t(`companion.menu.${key}.desc`), icon, href] : item)
  }
  localizedMenusCache.set(i18n.locale, rows)
  return rows
}

function menusForViews(i18n: I18nApi, views: ReadonlySet<string> | null): MenuItem[] {
  const all = localizedMenus(i18n)
  if (!views) return all.slice()
  const visible: MenuItem[] = []
  for (const item of all) {
    if (views.has(item[0])) visible.push(item)
  }
  return visible
}

export function activeMenus(hostContext?: PageHostContext | null): MenuItem[] {
  return menusForViews(hostI18n(hostContext), activeViewSet(hostContext?.catalog))
}

export function renderNavItems(activeView?: string, hostContext?: PageHostContext | null): string {
  const menus = activeMenus(hostContext)
  let out = ''
  for (const [id, title, , , href] of menus) {
    if (id === 'preferences' || DEV_VIEW_SET.has(id)) continue
    const target = href || `${DESKTOP.routes.page}?view=${id}`
    const active = id === activeView
    out += `<a class="desktop-nav-pill${active ? ' is-active' : ''}" href="${target}"${active ? ' aria-current="page"' : ''}${settingsSectionAttr(id)}>${title}</a>`
  }
  return out
}

export function renderSidebarGroups(activeView?: string, hostContext?: PageHostContext | null): string {
  const i18n = hostI18n(hostContext)
  const views = activeViewSet(hostContext?.catalog)
  const byId = new Map<string, MenuItem>()
  for (const item of menusForViews(i18n, views)) byId.set(item[0], item)
  const homeActive = !views || views.has('home')
  let out = ''
  for (const group of SIDEBAR_GROUPS) {
    let items = ''
    for (const id of group.ids) {
      if (id === 'home' && homeActive) {
        const active = activeView === 'home'
        items += `<a class="cf-sidebar-item${active ? ' is-active' : ''}" href="${DESKTOP.routes.page}"${active ? ' aria-current="page"' : ''}>${MENU_ICONS.home}<span>${i18n.t('companion.nav.home')}</span></a>`
        continue
      }
      const row = byId.get(id)
      if (!row) continue
      const [, title, , iconKey, href] = row
      const target = href || `${DESKTOP.routes.page}?view=${id}`
      const active = id === activeView
      items += `<a class="cf-sidebar-item${active ? ' is-active' : ''}" href="${target}"${active ? ' aria-current="page"' : ''}${settingsSectionAttr(id)}>${menuIcon(iconKey)}<span>${title}</span></a>`
    }
    if (!items) continue
    const labelKey = GROUP_I18N_KEY.get(group.label)
    const label = labelKey ? i18n.t(labelKey) : group.label
    out += `<div class="cf-sidebar-group"><div class="cf-sidebar-label">${label}</div>${items}</div>`
  }
  return out
}
