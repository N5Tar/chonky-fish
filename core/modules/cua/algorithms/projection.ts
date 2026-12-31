/**
 * Cua 桌面操控步骤投影纯算法（无 IO、无宿主依赖）。
 * 将 cua-driver / chonkyfish_cua 工具调用映射为工作台统一的 { kind: 'computer', title, summary, appId }。
 */

export interface CuaCallItem {
  readonly server?: unknown
  readonly namespace?: unknown
  readonly tool?: unknown
  readonly arguments?: unknown
}

export interface CuaPreviousProjection {
  readonly kind?: string
  readonly title?: string
  readonly summary?: string
  readonly appId?: string
}

export interface CuaCallProjection {
  readonly kind: 'computer'
  readonly title: string
  readonly summary: string
  readonly appId?: string
}

export interface ProjectCuaCallOptions {
  readonly serverNames: readonly string[]
  readonly maxAppIdentifierChars?: number
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)
const SERVER_WRAP_RE = /^mcp__|__$/g
const TOOL_PREFIX_RE = /^mcp__/
const APP_ID_RE = /^[A-Za-z0-9._-]+$/

const ACTION_LABELS: ReadonlyMap<string, string> = new Map(Object.entries({
  list_apps: '列出运行中的应用',
  list_windows: '列出窗口',
  get_window_state: '读取窗口状态',
  get_accessibility_tree: '读取无障碍树',
  screenshot: '截取窗口画面',
  take_screenshot: '截取窗口画面',
  launch_app: '启动应用',
  open_app: '启动应用',
  kill_app: '关闭应用',
  quit_app: '关闭应用',
  bring_to_front: '切换到前台',
  focus_window: '聚焦窗口',
  click: '点击界面元素',
  double_click: '双击界面元素',
  right_click: '右键点击',
  mouse_move: '移动指针',
  drag: '拖拽操作',
  scroll: '滚动视图',
  type_text: '输入文字',
  press_key: '按键',
  hotkey: '触发快捷键',
  wait: '等待界面更新',
}))

function safeAppIdentifier(value: unknown, maxLength: number): string | undefined {
  const id = text(value)
  if (!id || id.length > maxLength) return undefined
  if (!APP_ID_RE.test(id) || !id.includes('.')) return undefined
  return id
}

function extractTargetHint(toolName: string, args: object): string {
  if (toolName === 'hotkey') {
    const rawKeys = 'keys' in args ? args.keys : undefined
    const hotkey = 'hotkey' in args ? args.hotkey : undefined
    const keys = isUnknownArray(rawKeys)
      ? rawKeys.filter((k): k is string => typeof k === 'string' && Boolean(k.trim())).join('+')
      : text(hotkey || rawKeys)
    return keys ? ` ${keys}` : ''
  }
  if (toolName === 'press_key') {
    const key = text('key' in args ? args.key : undefined)
    return key ? ` ${key}` : ''
  }
  const label = text(
    ('element_label' in args && args.element_label) ||
    ('label' in args && args.label) ||
    ('target' in args && args.target) ||
    ('window_title' in args && args.window_title) ||
    ('title' in args && args.title),
  )
  if (label) {
    const clipped = label.length > 28 ? label.slice(0, 28) + '…' : label
    return `「${clipped}」`
  }
  return ''
}

export function isCuaServer(name: unknown, serverNames: readonly string[]): boolean {
  const normalized = text(name).toLowerCase()
  if (!normalized) return false
  return serverNames.includes(normalized)
}

export function projectCuaCall(
  item: CuaCallItem | null | undefined,
  previous: CuaPreviousProjection | null | undefined,
  { serverNames, maxAppIdentifierChars = 128 }: ProjectCuaCallOptions,
): CuaCallProjection | undefined {
  const server = text(item?.server || item?.namespace).replace(SERVER_WRAP_RE, '')
  const rawTool = text(item?.tool).replace(TOOL_PREFIX_RE, '')
  let serverPart = server
  let toolName = rawTool
  const dunder = rawTool.indexOf('__')
  if (dunder !== -1) {
    if (!serverPart) serverPart = rawTool.slice(0, dunder)
    toolName = rawTool.slice(dunder + 2)
  } else {
    const dot = rawTool.indexOf('.')
    if (dot !== -1) {
      if (!serverPart) serverPart = rawTool.slice(0, dot)
      toolName = rawTool.slice(dot + 1)
    }
  }
  if (!isCuaServer(serverPart, serverNames)) return undefined

  const rawArgs = item?.arguments
  const args: object = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const retained = previous?.kind === 'computer' ? previous : undefined
  const appId = safeAppIdentifier(
    ('bundle_id' in args && args.bundle_id) ||
    ('bundleId' in args && args.bundleId) ||
    ('app_id' in args && args.app_id) ||
    ('appId' in args && args.appId),
    maxAppIdentifierChars,
  ) || retained?.appId
  const title = text(
    ('app_name' in args && args.app_name) ||
    ('appName' in args && args.appName) ||
    ('application' in args && args.application) ||
    ('app' in args && args.app),
  ) || retained?.title || '桌面操控'
  const baseAction = ACTION_LABELS.get(toolName) || (toolName ? `执行 ${toolName}` : '桌面操控')
  const hint = extractTargetHint(toolName, args)
  return { kind: 'computer', title, summary: `${baseAction}${hint}`, appId }
}
