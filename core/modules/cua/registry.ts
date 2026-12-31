/**
 * Cua 桌面操控能力登记（6.4 登记层）。
 * 声明支持的后端、工具分类、默认配置、参数上限与算法绑定；计算逻辑在 ./algorithms/ 中。
 */
import { DESKTOP } from '../../contracts/spec.ts'
import {
  filterCuaTools,
  formatCuaToolOutput,
  injectDeliveryMode,
  isCuaToolEnabled,
  normalizeCuaConfig,
  resolveWorkCuaAttachment,
  type CuaBackendId,
  type CuaConfig,
  type CuaConfigLike,
  type CuaScope,
  type CuaToolLike,
  type FormatCuaOutputOptions,
  type ResolveWorkCuaAttachmentInput,
} from './algorithms/policy.ts'
import {
  isCuaServer as isCuaServerAlgo,
  projectCuaCall,
  type CuaCallItem,
  type CuaPreviousProjection,
} from './algorithms/projection.ts'

export type {
  CuaBackendId,
  CuaCodexPolicy,
  CuaConfig,
  CuaConfigLike,
  CuaDeliveryMode,
  CuaNativeInventoryEntry,
  CuaScope,
  CuaScopeConfig,
  CuaScopeConfigLike,
  CuaToolLike,
  FormatCuaOutputOptions,
  ResolveWorkCuaAttachmentInput,
  WorkCuaAttachmentDecision,
  WorkCuaAttachmentReason,
} from './algorithms/policy.ts'
export type { CuaCallItem, CuaCallProjection, CuaPreviousProjection } from './algorithms/projection.ts'

export type CuaToolGroupId = 'perception' | 'interaction' | 'lifecycle'

export interface CuaBackendDescriptor {
  readonly id: CuaBackendId
  readonly label: string
  readonly available: boolean
  readonly description: string
}

export interface CuaToolGroupDescriptor {
  readonly id: CuaToolGroupId
  readonly label: string
  readonly tools: readonly string[]
}

export const CUA_BACKENDS: Readonly<Record<CuaBackendId, CuaBackendDescriptor>> = Object.freeze({
  driver: Object.freeze({
    id: 'driver',
    label: '本机桌面驱动（cua-driver）',
    available: true,
    description: '通过本机签名守护进程 CuaDriver.app 与 macOS 无障碍树安全操控桌面应用。',
  }),
  sandbox: Object.freeze({
    id: 'sandbox',
    label: '隔离虚拟机沙箱（cua-sandbox）',
    available: false,
    description: '二期规划：独立 macOS/Linux 虚拟机隔离运行与实时接管。',
  }),
})

export const CUA_TOOL_GROUPS: readonly CuaToolGroupDescriptor[] = Object.freeze([
  Object.freeze({
    id: 'perception',
    label: '窗口感知',
    tools: Object.freeze(['list_apps', 'list_windows', 'get_window_state', 'get_accessibility_tree', 'screenshot', 'take_screenshot']),
  }),
  Object.freeze({
    id: 'interaction',
    label: '界面操作',
    tools: Object.freeze(['click', 'double_click', 'right_click', 'mouse_move', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey', 'wait']),
  }),
  Object.freeze({
    id: 'lifecycle',
    label: '应用生命周期',
    tools: Object.freeze(['launch_app', 'open_app', 'bring_to_front', 'focus_window', 'kill_app', 'quit_app']),
  }),
])

const TOOL_GROUP_BY_NAME = new Map<string, CuaToolGroupId>()
for (const group of CUA_TOOL_GROUPS) {
  for (const tool of group.tools) TOOL_GROUP_BY_NAME.set(tool, group.id)
}

export const CUA_DELIVERY_MODE_TOOLS: ReadonlySet<string> = Object.freeze(new Set([
  'click',
  'double_click',
  'right_click',
  'mouse_move',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
]))

export const CUA_SERVER_NAMES: readonly string[] = Object.freeze([
  DESKTOP.cua.serverName,
  DESKTOP.cua.binaryName,
  'cua_driver',
])

export const DEFAULT_CUA_CONFIG: CuaConfig = Object.freeze({
  schema: DESKTOP.cua.schema,
  backend: 'driver',
  binaryPath: '',
  deliveryMode: 'background',
  codexPolicy: 'auto',
  scopes: Object.freeze({
    work: Object.freeze({ enabled: true, disabledTools: Object.freeze([]) }),
    pet: Object.freeze({ enabled: false, disabledTools: Object.freeze(['kill_app']) }),
  }),
})

export function classifyCuaTool(toolName: string): CuaToolGroupId {
  return TOOL_GROUP_BY_NAME.get(toolName) ?? 'interaction'
}

export const cuaRegistry = Object.freeze({
  spec: DESKTOP.cua,
  backends: CUA_BACKENDS,
  toolGroups: CUA_TOOL_GROUPS,
  serverNames: CUA_SERVER_NAMES,
  deliveryModeTools: CUA_DELIVERY_MODE_TOOLS,
  defaults: DEFAULT_CUA_CONFIG,
  normalizeConfig: (raw: unknown): CuaConfig => normalizeCuaConfig(raw, DEFAULT_CUA_CONFIG, DESKTOP.cua),
  isToolEnabled: (toolName: unknown, config: CuaConfigLike | null | undefined, scope: CuaScope): boolean =>
    isCuaToolEnabled(toolName, config, scope),
  filterTools: <T extends CuaToolLike>(tools: readonly T[] | null | undefined, config: CuaConfigLike | null | undefined, scope: CuaScope): T[] =>
    filterCuaTools(tools, config, scope),
  resolveWorkAttachment: (input: ResolveWorkCuaAttachmentInput) => resolveWorkCuaAttachment(input),
  applyDeliveryMode: (toolName: unknown, args: unknown, deliveryMode: unknown): Record<string, unknown> =>
    injectDeliveryMode(toolName, args, deliveryMode, CUA_DELIVERY_MODE_TOOLS),
  formatOutput: (result: unknown, options?: FormatCuaOutputOptions): string => formatCuaToolOutput(result, {
    maxImageBytes: DESKTOP.cua.maxImageBytes,
    maxOutputChars: DESKTOP.cua.maxOutputChars,
    ...options,
  }),
  isCuaServer: (name: unknown): boolean => isCuaServerAlgo(name, CUA_SERVER_NAMES),
  projectCall: (
    item: CuaCallItem | null | undefined,
    previous?: CuaPreviousProjection | null,
    limits?: { readonly maxAppIdentifierChars?: number },
  ) => projectCuaCall(item, previous, {
    serverNames: CUA_SERVER_NAMES,
    maxAppIdentifierChars: limits?.maxAppIdentifierChars || DESKTOP.work.maxAppIdentifierChars,
  }),
})
