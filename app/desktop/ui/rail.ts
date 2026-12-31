/**
 * 全局左侧窄图标栏（工作台 / 宠物陪伴 / 定时任务 / 监控）统一定义与渲染器。
 * 同时被 app/desktop/pages/ui-shell.ts 与 app/desktop/ui/work/build.mjs 复用。
 */

export type RailModuleId = 'work' | 'companion' | 'scheduledTasks' | 'monitor'

export interface RailItemDefinition {
  readonly id: RailModuleId
  readonly workButtonId: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly iconSvg?: string
  readonly requiresWork?: boolean
  readonly workTarget?: 'monitor'
  readonly ariaControls?: string
}

export interface RailLabels {
  readonly rail?: string
  readonly switchPage?: string
  readonly work?: string
  readonly companion?: string
  readonly scheduledTasks?: string
  readonly monitor?: string
}

interface BaseRailOptions {
  readonly workEnabled?: boolean
  readonly avatarSrc?: string
  readonly labels?: RailLabels
  readonly toolsHtml?: string
  readonly bottomHtml?: string
  readonly bottomAttrs?: string
}

export type ActivityRailOptions =
  | (BaseRailOptions & {
      readonly mode: 'shell'
      readonly activeModule: 'companion' | 'scheduledTasks'
      readonly sourceView: string
      readonly webview2?: boolean
      readonly companionHref: string
      readonly companionChatHref: string
      readonly canOpenChat: boolean
      readonly tasksHref: string
    })
  | (BaseRailOptions & {
      readonly mode: 'work'
      readonly activeModule: RailModuleId
    })

export const RAIL_ITEMS: readonly RailItemDefinition[] = Object.freeze([
  {
    id: 'work',
    workButtonId: 'sessionsNav',
    labelKey: 'nav.work',
    defaultLabel: '工作台',
    iconSvg: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M8 6V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1M3 12h18M12 11v3"/></svg>',
    requiresWork: true,
  },
  { id: 'companion', workButtonId: 'companion', labelKey: 'nav.companion', defaultLabel: '宠物陪伴' },
  {
    id: 'scheduledTasks',
    workButtonId: 'scheduledTasks',
    labelKey: 'nav.scheduledTasks',
    defaultLabel: '定时任务',
    iconSvg: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  },
  {
    id: 'monitor',
    workButtonId: 'monitorNav',
    labelKey: 'nav.monitor',
    defaultLabel: '监控',
    iconSvg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
    requiresWork: true,
    workTarget: 'monitor',
    ariaControls: 'monitorPage',
  },
])

const ESCAPES = new Map<string, string>([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;']])
const esc = (text: string): string => text.replace(/[&<>"]/g, ch => ESCAPES.get(ch) ?? ch)

export function renderActivityRail(options: ActivityRailOptions): string {
  const isWork = options.mode === 'work'
  const workEnabled = isWork ? options.workEnabled !== false : Boolean(options.workEnabled)
  const avatarHtml = options.avatarSrc
    ? `<img src="${esc(options.avatarSrc)}" width="22" height="22" alt=""/>`
    : '<span class="cf-page-switch-fallback" aria-hidden="true">🐟</span>'

  let buttons = ''
  for (const item of RAIL_ITEMS) {
    if (item.requiresWork && !workEnabled) continue
    const active = item.id === options.activeModule
    const label = esc(options.labels?.[item.id] ?? item.defaultLabel)
    const content = item.id === 'companion' ? avatarHtml : (item.iconSvg ?? '')
    const current = active ? ' aria-current="page"' : ''
    const cls = active ? 'rail-btn is-active' : 'rail-btn'
    const labelAttrs = ` title="${label}"${isWork ? ` data-i18n-title="${item.labelKey}"` : ''} aria-label="${label}"${isWork ? ` data-i18n-aria="${item.labelKey}"` : ''}`

    let tag: 'a' | 'button' = 'button'
    let navAttrs = ''
    let extraAttrs = ''
    if (isWork) {
      if (item.ariaControls) extraAttrs = ` aria-controls="${item.ariaControls}"`
    } else if (item.requiresWork) {
      extraAttrs = ' hidden'
      navAttrs = ` data-open-work="${esc(options.sourceView || 'home')}"${options.webview2 ? ' data-webview2' : ''}${item.workTarget ? ` data-work-target="${item.workTarget}"` : ''}`
    } else if (item.id === 'companion') {
      if (!active) { tag = 'a'; navAttrs = ` href="${esc(options.companionHref)}" data-rail-nav="companion"` }
      else if (options.canOpenChat) { tag = 'a'; navAttrs = ` href="${esc(options.companionChatHref)}"` }
    } else if (active) {
      navAttrs = ' data-rail-nav="scheduled-tasks"'
    } else {
      tag = 'a'
      navAttrs = ` href="${esc(options.tasksHref)}" data-rail-nav="scheduled-tasks"`
    }

    const identity = isWork ? `class="${cls}" id="${item.workButtonId}" type="button"`
      : `${tag === 'button' ? 'type="button" ' : ''}class="${cls}"`
    buttons += `<${tag} ${identity}${current}${navAttrs}${labelAttrs}${extraAttrs}>${content}</${tag}>`
  }

  const railLabel = esc(options.labels?.rail ?? '导航与工具')
  const switchLabel = esc(options.labels?.switchPage ?? '切换页面')
  return `<div class="activity-rail" aria-label="${railLabel}"${isWork ? ' data-i18n-aria="sidebar.rail"' : ''}><nav class="page-switch" aria-label="${switchLabel}"${isWork ? ' data-i18n-aria="nav.switchPage"' : ''}>${buttons}</nav><span class="rail-sep" aria-hidden="true"></span><div class="rail-tools">${options.toolsHtml ?? ''}</div><div class="rail-bottom"${options.bottomAttrs ?? ''}>${options.bottomHtml ?? ''}</div></div>`
}
