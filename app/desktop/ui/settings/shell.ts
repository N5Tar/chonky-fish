import { dismissOnBackdrop, showDialog } from '../dialog.ts'
import { onLocaleChange, t } from '../i18n.ts'

// Single unified settings shell shared by Workbench and Companion.
// Sections are explicitly organized into Shared, Companion ({name}), and Workbench.
// Empty groups are hidden automatically; last-selected section persists in memory.
export type SettingsGroupId = 'shared' | 'companion' | 'work'
export type SettingsExtraSection =
  | readonly [id: string, nameKey: string, keywords: string]
  | readonly [id: string, groupId: SettingsGroupId, nameKey: string, keywords: string]

export interface SettingsShellOptions {
  readonly dialog: HTMLDialogElement
  readonly entry?: HTMLElement | null
  readonly beforeOpen?: () => void
  readonly afterClose?: () => void
  readonly onSelect?: (id: string, requested?: string) => void
  readonly extraSections?: readonly SettingsExtraSection[]
}

export interface SettingsShellHandle {
  sync(): void
  open(id?: string): void
  close(): void
  isOpen(): boolean
  setCompanionName(name: string): void
}

type IconNodeSpec = readonly [tag: string, attrs: Readonly<Record<string, string>>]
type SectionDef = readonly [id: string, groupId: SettingsGroupId, nameKey: string, keywords: string]

interface ShellItem {
  readonly id: string
  readonly groupId: SettingsGroupId
  readonly groupIndex: number
  readonly groupNameKey: string
  readonly nameKey: string
  name: string
  readonly button: HTMLButtonElement
  readonly labelSpan: HTMLSpanElement
  readonly pane: HTMLElement
  readonly baseKeywords: string
  keywords: string
}

interface ShellGroup {
  readonly id: SettingsGroupId
  readonly node: HTMLElement
  readonly key: string
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const iconSpecs: Readonly<Record<string, readonly IconNodeSpec[]>> = {
  search: [['circle', { cx: '10', cy: '10', r: '7' }], ['path', { d: 'm15 15 6 6' }]],
  general: [['path', { d: 'M3 7h4m6 0h8M3 17h8m6 0h4' }], ['circle', { cx: '10', cy: '7', r: '3' }], ['circle', { cx: '14', cy: '17', r: '3' }]],
  appearance: [['path', { d: 'M12 22a10 10 0 1 1 10-10c0 3-2 4-4.5 4H14a2 2 0 0 0-2 3c1 1 2 3 0 3Z' }], ['circle', { cx: '6', cy: '12', r: '.7' }], ['circle', { cx: '9', cy: '7', r: '.7' }], ['circle', { cx: '14', cy: '6', r: '.7' }], ['circle', { cx: '18', cy: '10', r: '.7' }]],
  storage: [['ellipse', { cx: '12', cy: '6', rx: '8', ry: '3' }], ['path', { d: 'M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6' }]],
  companionFeatures: [['path', { d: 'M4 7h10M18 7h2M4 17h4M12 17h8' }], ['circle', { cx: '16', cy: '7', r: '2' }], ['circle', { cx: '10', cy: '17', r: '2' }]],
  companionVoice: [['rect', { x: '9', y: '2', width: '6', height: '12', rx: '3' }], ['path', { d: 'M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8' }]],
  companionTransfer: [['path', { d: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }]],
  companionMcp: [['path', { d: 'M9 6v7m6-7v7M6 10h12v4a6 6 0 0 1-12 0v-4ZM12 20v2M9 2v4M15 2v4' }]],
  companionCua: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2.2' }], ['path', { d: 'M8 20h8M12 16v4' }], ['path', { d: 'm10.5 8 4.8 2.4-2.1.7-.7 2.1Z' }]],
  chat: [['path', { d: 'M21 15a3 3 0 0 1-3 3H7l-4 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3ZM7 8h10M7 13h6' }]],
  providers: [['rect', { x: '3', y: '7', width: '18', height: '14', rx: '4' }], ['path', { d: 'M12 7V3H8M8 12v3m8-3v3M3 14H1m22 0h-2' }]],
  agentRoles: [['circle', { cx: '9', cy: '8', r: '3' }], ['path', { d: 'M3.5 19a5.5 5.5 0 0 1 11 0' }], ['circle', { cx: '17', cy: '9.5', r: '2.2' }], ['path', { d: 'M15.5 14.5a4.5 4.5 0 0 1 5 4.5' }]],
  monitor: [['path', { d: 'M3 12h4l3-8 4 16 3-8h4' }]],
  memories: [['path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 1 4 17.5ZM4 5.5v12M8 7h8M8 11h8M8 15h5' }]],
  spellbook: [['path', { d: 'M12 2.5l2.3 6.2 6.2 2.3-6.2 2.3L12 19.5l-2.3-6.2L3.5 11l6.2-2.3Z' }], ['circle', { cx: '19', cy: '18.5', r: '1.3' }]],
  mcp: [['path', { d: 'M9 6v7m6-7v7M6 10h12v4a6 6 0 0 1-12 0v-4ZM12 20v2M9 2v4M15 2v4' }]],
  cua: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2.2' }], ['path', { d: 'M8 20h8M12 16v4' }], ['path', { d: 'm10.5 8 4.8 2.4-2.1.7-.7 2.1Z' }]],
  quickDecision: [['path', { d: 'M13.5 2 4 14h7l-.5 8L20 10h-7Z' }]],
  worktrees: [['circle', { cx: '6', cy: '5', r: '2.5' }], ['circle', { cx: '6', cy: '19', r: '2.5' }], ['circle', { cx: '18', cy: '19', r: '2.5' }], ['path', { d: 'M6 8v8M6 9c0 5 12 1 12 7' }]],
  close: [['path', { d: 'm6 6 12 12M18 6 6 18' }]],
}

function makeIcon(name: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('viewBox', '0 0 24 24')
  const spec = Object.hasOwn(iconSpecs, name) ? iconSpecs[name] : iconSpecs.general
  for (const [tag, attrs] of spec) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const k in attrs) {
      if (Object.hasOwn(attrs, k)) node.setAttribute(k, attrs[k])
    }
    svg.append(node)
  }
  return svg
}

const GROUP_DEFS: readonly (readonly [SettingsGroupId, string])[] = [
  ['shared', 'settings.group.shared'],
  ['companion', 'settings.group.companion'],
  ['work', 'settings.group.work'],
]

const sections: readonly SectionDef[] = [
  // 公共配置 (shared across both surfaces; each appears once)
  ['general', 'shared', 'settings.section.general', '语言 language english 中文 我的头像 个人头像 头像 照片 更换头像 owner avatar profile photo 鱼鱼提醒 工作通知 notifications 待我处理 结束 防休眠 锁屏 睡眠 keep awake sleep idle'],
  ['appearance', 'shared', 'settings.section.appearance', '主题 theme appearance 皮肤 背景 壁纸 图片 深色 dark 浅色 light 系统 配色 透明度 玻璃 模糊 遮罩 材质 导入 导出'],
  ['providers', 'shared', 'settings.section.providers', '智能体提供方 providers Codex Antigravity agy Cursor Grok DSH DeepSeek CLI 登录 login 认证 账号 模型 model 环境变量 启动参数 运行环境 用量 配额 后台检查 CODEX_HOME API 密钥 连接 厂商 文本生成器 用途 版本控制 语音后处理 记忆整理 模型厂商 vendors purposes connections text generators'],
  ['storage', 'shared', 'settings.section.storage', '存储空间 磁盘 占用 storage disk usage space cache 缓存 清理 clean worktrees 模型 资料'],
  // 陪伴配置 (label follows current pet name safely)
  ['companionFeatures', 'companion', 'settings.section.companionFeatures', '功能开关 主动搭话 proactive 日记 diary 技能 skills 感知 perception 记忆 memory 陪伴 companion 月月 鱼鱼'],
  ['companionVoice', 'companion', 'settings.section.companionVoice', '语音 voice tts 音色 语速 阿里云 百炼 系统语音 试听 preview'],
  ['companionTransfer', 'companion', 'settings.section.companionTransfer', '导入 导出 迁移 migration transfer fishpack 备份 恢复 backup export import'],
  ['companionMcp', 'companion', 'settings.section.companionMcp', 'MCP 服务 servers 工具 tools 陪伴 companion 外部连接 HTTP stdio Google 导入 JSON'],
  ['companionCua', 'companion', 'settings.section.companionCua', '桌面操控 desktop control Cua cua-driver 陪伴 companion 辅助功能 录屏 无障碍 自动化'],
  // 工作台配置
  ['chat', 'work', 'settings.section.chat', '聊天 chat 插话 steer 运行中 按键 Enter 发送 排队 queue 下一轮 工作台 收尾会话清理 归档 物理清理 保留天数 到期 自动清理 settled session cleanup archived session cleanup retention days automatic cleanup auto cleanup auto-cleanup purge'],
  ['agentRoles', 'work', 'settings.section.agentRoles', '子智能体 分工 头像 并发 并发数 最大并发 上限 批量 并行 agent roles avatar coding ui review provider model effort concurrency concurrent parallel limit batch 自动 跟随 记忆 固定'],
  ['spellbook', 'work', 'settings.section.spellbook', '魔法书 spellbook 短咒 咒语 铸咒 咒文 试招 slash commands /spell /poteto /bloodlust prompt templates'],
  ['monitor', 'work', 'settings.section.monitor', '监控 工具 技能 调用 次数 耗时 tools skills duration calls'],
  ['memories', 'work', 'settings.section.memories', '记忆 memories 工作台 会话 偏好 memory 长期记忆 查看记忆 记忆列表 saved memories'],
  ['mcp', 'work', 'settings.section.mcp', 'MCP 服务 servers 工具 tools 工作台 work 接入 外部连接 HTTP stdio Google 导入 JSON'],
  ['cua', 'work', 'settings.section.cua', '桌面操控 desktop control Cua cua-driver 工作台 work 桌面 辅助功能 录屏 无障碍 自动化'],
  ['quickDecision', 'work', 'settings.section.quickDecision', '快速决策 quick decision 内嵌浏览器 browser 网页自动化 本地模型 Turion Jev CPU GPU Metal Vulkan Apple Silicon 显卡 推理设备 闲置 卸载 休眠 预加载 Hugging Face 下载 安装 开启 启用'],
  ['worktrees', 'work', 'settings.section.worktrees', '工作树 worktrees Git Worktree 清理 clean 分支 branch 项目 目录'],
]

function sanitizeName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32)
}

export function createSettingsShell({
  dialog,
  entry,
  beforeOpen,
  afterClose,
  onSelect,
  extraSections = [],
}: SettingsShellOptions): SettingsShellHandle {
  dialog.classList.add('fish-preferences')
  dialog.setAttribute('aria-labelledby', 'settingsTitle')
  const panesById = new Map<string, HTMLElement>()
  for (const child of dialog.children) {
    if (child instanceof HTMLElement && child.dataset.panel && !panesById.has(child.dataset.panel)) {
      panesById.set(child.dataset.panel, child)
    }
  }

  const layout = document.createElement('div')
  layout.className = 'prefs-layout'
  const side = document.createElement('aside')
  side.className = 'prefs-sidebar'
  const searchLabel = document.createElement('label')
  searchLabel.className = 'prefs-search'
  const search = document.createElement('input')
  search.type = 'search'
  search.placeholder = t('settings.searchPlaceholder')
  search.setAttribute('aria-label', t('settings.searchLabel'))
  search.setAttribute('aria-keyshortcuts', '/')
  search.autocomplete = 'off'
  const kbd = document.createElement('kbd')
  kbd.textContent = '/'
  searchLabel.append(makeIcon('search'), search, kbd)
  const nav = document.createElement('nav')
  nav.setAttribute('aria-label', t('settings.categories'))
  const none = document.createElement('div')
  none.className = 'prefs-none'
  none.hidden = true
  none.textContent = t('settings.noMatches')
  side.append(searchLabel, nav, none)

  const content = document.createElement('div')
  content.className = 'prefs-content'
  const titleBar = document.createElement('div')
  titleBar.className = 'prefs-title'
  const crumb = document.createElement('span')
  crumb.className = 'prefs-crumb'
  crumb.textContent = t('settings.title')
  const slash = document.createElement('span')
  slash.textContent = '/'
  const titleNode = document.createElement('strong')
  titleNode.id = 'settingsTitle'
  const close = document.createElement('button')
  close.type = 'button'
  close.id = 'closeSettings'
  close.setAttribute('aria-label', t('settings.close'))
  close.title = t('settings.closeTitle')
  close.autofocus = true
  close.append(makeIcon('close'))
  titleBar.append(crumb, slash, titleNode, close)
  const body = document.createElement('div')
  body.className = 'prefs-body'
  content.append(titleBar, body)
  layout.append(side, content)

  const items: ShellItem[] = []
  const groups: ShellGroup[] = []
  let companionGroup: ShellGroup | undefined
  let companionName = ''

  function groupLabel(groupId: SettingsGroupId, nameKey: string): string {
    if (groupId === 'companion') {
      const name = companionName || t('companion.defaultName')
      return t(nameKey, { name })
    }
    return t(nameKey)
  }

  const existingIds = new Set(sections.map(([id]) => id))
  const paneSections: SectionDef[] = [...sections]
  for (const row of extraSections) {
    const normalized: SectionDef = row.length === 4 ? row : [row[0], 'work', row[1], row[2]]
    if (!existingIds.has(normalized[0])) paneSections.push(normalized)
  }

  const sectionsByGroup = new Map<SettingsGroupId, SectionDef[]>()
  for (const [groupId] of GROUP_DEFS) sectionsByGroup.set(groupId, [])
  for (const def of paneSections) sectionsByGroup.get(def[1])?.push(def)

  for (const [groupId, nameKey] of GROUP_DEFS) {
    const groupRows = sectionsByGroup.get(groupId) ?? []
    const header = document.createElement('small')
    header.dataset.group = groupId
    header.textContent = groupLabel(groupId, nameKey)
    const groupNodes: HTMLButtonElement[] = []
    const groupIndex = groups.length
    for (const [id, , sectionKey, keywords] of groupRows) {
      const pane = panesById.get(id)
      if (!pane) continue
      const name = t(sectionKey)
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.setting = id
      button.dataset.group = groupId
      button.append(makeIcon(id))
      const labelSpan = document.createElement('span')
      labelSpan.textContent = name
      button.append(labelSpan)
      button.onclick = () => select(id)
      pane.hidden = true
      body.append(pane)
      items.push({
        id,
        groupId,
        groupIndex,
        groupNameKey: nameKey,
        nameKey: sectionKey,
        name,
        button,
        labelSpan,
        pane,
        baseKeywords: keywords,
        keywords: '',
      })
      groupNodes.push(button)
    }
    if (!groupNodes.length) continue
    nav.append(header, ...groupNodes)
    const groupEntry: ShellGroup = { id: groupId, node: header, key: nameKey }
    groups.push(groupEntry)
    if (groupId === 'companion') companionGroup = groupEntry
  }

  const groupVisible = new Array<boolean>(groups.length)

  function refreshKeywords(): void {
    const groupTitles = new Map<SettingsGroupId, string>()
    for (const [gId, gKey] of GROUP_DEFS) groupTitles.set(gId, groupLabel(gId, gKey))
    for (const item of items) {
      const groupTitle = groupTitles.get(item.groupId) ?? t(item.groupNameKey)
      item.keywords = (item.name + ' ' + groupTitle + ' ' + item.baseKeywords).toLowerCase()
    }
  }
  refreshKeywords()

  function setCompanionName(name: string): void {
    const next = sanitizeName(name)
    if (next === companionName) return
    companionName = next
    if (companionGroup) companionGroup.node.textContent = groupLabel(companionGroup.id, companionGroup.key)
    refreshKeywords()
    if (dialog.open) filter()
  }

  onLocaleChange(() => {
    search.placeholder = t('settings.searchPlaceholder')
    search.setAttribute('aria-label', t('settings.searchLabel'))
    nav.setAttribute('aria-label', t('settings.categories'))
    none.textContent = t('settings.noMatches')
    crumb.textContent = t('settings.title')
    close.setAttribute('aria-label', t('settings.close'))
    close.title = t('settings.closeTitle')
    for (const group of groups) group.node.textContent = groupLabel(group.id, group.key)
    for (const item of items) {
      item.name = t(item.nameKey)
      item.labelSpan.textContent = item.name
    }
    refreshKeywords()
    if (selected) titleNode.textContent = selected.name
    if (dialog.open) filter()
  })

  dialog.append(layout)
  let selected: ShellItem | null = null
  let lastSelected: string | null = null
  let results: ShellItem[] = []
  let cursor = -1
  const available = (item: ShellItem): boolean => item.pane.dataset.available === 'true'

  function highlight(index: number): void {
    const prev = results[cursor]
    if (prev) prev.button.classList.remove('focused')
    cursor = index
    const next = results[cursor]
    if (next) {
      next.button.classList.add('focused')
      next.button.scrollIntoView({ block: 'nearest' })
    }
  }

  function filter(): void {
    const query = search.value.trim().toLowerCase()
    const prevHighlighted = results[cursor]
    if (prevHighlighted) prevHighlighted.button.classList.remove('focused')
    const matched: ShellItem[] = []
    groupVisible.fill(false)
    for (const item of items) {
      const ok = available(item) && (!query || item.keywords.includes(query))
      item.button.hidden = !ok
      if (ok) {
        matched.push(item)
        groupVisible[item.groupIndex] = true
      }
    }
    for (let i = 0; i < groups.length; i += 1) {
      groups[i].node.hidden = !groupVisible[i]
    }
    results = matched
    cursor = -1
    none.hidden = matched.length > 0
    highlight(query && matched.length ? 0 : -1)
  }

  function select(id?: string, explicit = false): void {
    const targetId = id === 'models' || id === 'textGenerators' ? 'providers' : id ?? lastSelected
    const next = items.find(item => item.id === targetId && available(item)) || items.find(available)
    if (!next) return
    const changed = selected !== next
    selected = next
    lastSelected = next.id
    for (const item of items) {
      item.pane.hidden = item !== next
      if (item === next) item.button.setAttribute('aria-current', 'page')
      else item.button.removeAttribute('aria-current')
    }
    titleNode.textContent = next.name
    const query = search.value.trim()
    search.value = ''
    filter()
    if (changed || query || (explicit && targetId === 'providers')) {
      next.pane.dispatchEvent(new CustomEvent('settings-selected', { detail: query }))
      onSelect?.(next.id, id)
    }
  }

  function sync(): void {
    const hasAny = items.some(available)
    if (entry) entry.hidden = !hasAny
    if (!dialog.open) return
    if (!hasAny) dismiss()
    else if (!selected || !available(selected)) select()
    else filter()
  }

  function open(id?: string): void {
    if (dialog.open) {
      select(id, Boolean(id))
      return
    }
    if (!items.some(available) || document.querySelector('dialog:modal')) return
    beforeOpen?.()
    selected = null
    if (entry) showDialog(dialog, entry)
    else dialog.showModal()
    select(id)
    close.focus({ preventScroll: true })
  }

  entry?.addEventListener('click', () => open())
  dialog.addEventListener('settings-update', sync)

  function dismiss(): void {
    if (!dialog.open) return
    dialog.close()
    selected = null
    if (afterClose) afterClose()
    else entry?.focus({ preventScroll: true })
  }

  dialog.addEventListener('pointerdown', event => {
    const menu = layout.querySelector('details[data-prefs-menu][open]')
    if (menu instanceof HTMLDetailsElement && event.target instanceof Node && !menu.contains(event.target)) {
      menu.open = false
    }
  }, true)
  dismissOnBackdrop(dialog, dismiss)
  close.onclick = dismiss
  search.oninput = filter

  const isWindows = /Win/i.test(navigator.platform || navigator.userAgent || '')
  document.addEventListener('keydown', event => {
    if (!dialog.open) {
      const primaryMod = isWindows ? (event.ctrlKey && !event.metaKey) : (event.metaKey && !event.ctrlKey)
      if (primaryMod && !event.repeat && (event.key === ',' || (event.altKey && event.code === 'KeyA'))) {
        event.preventDefault()
        open(event.altKey ? 'appearance' : undefined)
      }
      return
    }
    const targetEl = event.target instanceof Element ? event.target : null
    if (targetEl?.closest('.cf-dropdown-trigger') && ['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return
    if (targetEl?.closest('[data-settings-keys]') && ['ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(event.key)) return
    event.stopImmediatePropagation()
    if (event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      const menu = layout.querySelector('details[data-prefs-menu][open]')
      if (menu instanceof HTMLDetailsElement) {
        menu.open = false
        menu.querySelector('summary')?.focus()
      } else if (search.value) {
        search.value = ''
        filter()
      } else if (dialog.dispatchEvent(new CustomEvent('settings-escape', { cancelable: true }))) {
        dismiss()
      }
    } else if (
      event.key === '/' &&
      !event.composedPath().some(node => node instanceof Element && node.matches('input, textarea, [contenteditable]'))
    ) {
      event.preventDefault()
      search.focus()
    } else if (event.target === search && results.length) {
      if (event.key === 'Enter') {
        event.preventDefault()
        const targetItem = results[Math.max(0, cursor)]
        if (targetItem) select(targetItem.id)
        selected?.button.focus()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        highlight(event.key === 'ArrowDown' ? (cursor + 1) % results.length : (cursor <= 0 ? results.length : cursor) - 1)
      }
    }
  }, true)

  sync()
  return { sync, open, close: dismiss, isOpen: () => dialog.open, setCompanionName }
}
