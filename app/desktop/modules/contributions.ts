import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { SKILL_TOOL_NAMES } from '../../../core/modules/skills/tools.ts'
import { mcpManagementTools } from './mcp-manager.ts'

export interface RouteContribution {
  readonly path: string
  readonly kind: 'prefix' | 'exact'
}

export interface PluginContributions {
  paths: RouteContribution[]
  layout: string | undefined
  tools: string[]
  toolPrefix: string | null
}

// 只引用合约键。嵌入页共享一个分发器，所有权通过 views 校验。
const routeKeyEntries: readonly (readonly [string, readonly string[]])[] = [
  ['desktop.plugins', ['plugins', 'scheduledTasksPage', 'uiTokens', 'uiComponentsCss', 'uiComponentsJs', 'uiSettingsJs', 'uiScheduledTasksJs']],
  ['desktop.preferences', ['preferences', 'storage']],
  ['desktop.ui-kit', ['uiKitPage']],
  ['desktop.config', ['config', 'settingsPage']],
  ['desktop.migration', ['migrationExport', 'migrationImportInspect', 'migrationImportCommit', 'migrationImportCancel', 'migrationStatus']],
  ['desktop.hello', ['hello']],
  ['connections.models', ['models']],
  ['connections.mcp', ['mcp']],
  ['connections.cua', ['cua']],
  ['companion.state', ['state']],
  ['companion.chat', ['chat', 'chatSend', 'chatReset', 'chatStop', 'chatStream', 'turn']],
  ['companion.proactive', ['session', 'proactive', 'proactiveUnreadClear']],
  ['companion.schedule', ['schedule', 'schedulePage']],
  ['companion.skills', ['skills', 'skillsPage']],
  ['companion.diary', ['diary']],
  ['companion.abs', ['abs', 'absActivities']],
  ['companion.perception', ['perception']],
  ['companion.social', ['social']],
  ['companion.voice', [
    'voiceBundle', 'voiceCapabilities', 'voiceSettings', 'voiceSources', 'voicePreview', 'voiceAudio',
    'voiceCalls', 'voiceForeground', 'voiceSynthesis', 'voiceCancel', 'voiceAssets',
    ...(ROUTES.voiceCredentials ? ['voiceCredentials'] : []),
  ]],
]

const layoutMap = new Map<string, string>([
  ['desktop.config', 'config'],
  ['companion.chat', 'workspace'],
  ['companion.diary', 'diary'],
  ['companion.persona', 'personalProfile'],
  ['companion.voice', 'voice'],
  ['companion.memory', 'personalProfile'],
])

const toolListMap = new Map<string, readonly string[]>([
  ['companion.mcp-manager', mcpManagementTools.map(tool => tool.name)],
  ['companion.tools', ['bash', 'read', 'write', 'edit', 'read_image', 'web_search', 'web_fetch']],
  ['companion.tasks', ['fish_task_start', 'fish_task_list', 'fish_task_inspect', 'fish_task_cancel']],
  ['companion.skills', SKILL_TOOL_NAMES],
  ['companion.diary', ['diary']],
  ['companion.perception', ['perception_get_owner_state']],
  ['companion.schedule', ['fish_schedule']],
  ['companion.social', ['social_send_owner_message', 'social_list_identities', 'social_list_inbox', 'social_read_messages', 'social_send_message']],
  ['work.handoff', DESKTOP.work.companion.tools],
])

const PREFIX_ROUTE_KEYS: ReadonlySet<string> = new Set(['models', 'mcp', 'cua'])
const ROUTE_PATHS = new Map<string, string>()
for (const [key, value] of Object.entries(ROUTES)) {
  if (typeof value === 'string') ROUTE_PATHS.set(key, value)
}
for (const [key, value] of Object.entries(DESKTOP.routes)) {
  if (typeof value === 'string' && value) ROUTE_PATHS.set(key, value)
}

const routeMap = new Map<string, readonly RouteContribution[]>(
  routeKeyEntries.map(([id, keys]) => [
    id,
    keys.map(key => ({
      path: ROUTE_PATHS.get(key) ?? '',
      kind: PREFIX_ROUTE_KEYS.has(key) ? 'prefix' : 'exact',
    })),
  ]),
)

export function contributions(id: string): PluginContributions {
  const paths = routeMap.get(id)
  const tools = toolListMap.get(id)
  const toolPrefix = id === 'companion.mcp-tools' ? 'mcp__'
    : id === 'companion.cua-tools' ? DESKTOP.cua.toolPrefix
    : null
  return {
    paths: paths ? paths.slice() : [],
    layout: layoutMap.get(id),
    tools: tools ? tools.slice() : [],
    toolPrefix,
  }
}
