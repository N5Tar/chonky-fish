import { DESKTOP } from '../../../core/contracts/spec.ts'
import { desktopPlugins, type DesktopPluginDefinition } from '../../desktop/modules/index.ts'
import { activationRequirements, planPlugins } from '../../desktop/plugin-host.ts'
import { windowsWorkPlugins, type WorkPluginManifest } from '../../desktop/work/manifest.ts'

// Opt in individually. An additional Mac plugin must never receive a Windows
// grant, a route, a timer or a subprocess just because it was added upstream.
const work = new Map<string, WorkPluginManifest>(windowsWorkPlugins.map(entry => [entry.id, entry]))
const supported: ReadonlySet<string> = new Set([
  ...work.keys(),
  DESKTOP.scheduledTasks.pluginId,
  'desktop.plugins', 'desktop.appearance', 'desktop.home', 'desktop.preferences', 'desktop.config',
  'desktop.hello', 'desktop.migration', 'connections.models', 'connections.mcp', 'connections.cua',
  'companion.state', 'companion.wallet', 'companion.persona', 'companion.codex', 'companion.chat',
  'companion.proactive', 'companion.schedule', 'companion.skills', 'companion.diary',
  'companion.memory', 'companion.abs', 'companion.voice',
  'companion.tasks', 'companion.social', 'pet.avatar', 'pet.quick-chat',
])

export const windowsPlugins: readonly DesktopPluginDefinition[] = Object.freeze(
  desktopPlugins.filter(entry => supported.has(entry.id)).map(entry => {
    // A required attachment may point back to an owner, e.g. work.visual.
    // Check against the unfiltered catalog so that omissions fail at build time.
    for (const id of activationRequirements(entry, desktopPlugins)) {
      if (!supported.has(id)) throw new Error(`Windows 插件 ${entry.id} 缺少依赖 ${id}`)
    }
    const override = work.get(entry.id)
    if (entry.permissions.includes('full-access') || override?.permissions.includes('full-access')) {
      throw new Error('Windows 陪伴版没有全权限工具')
    }
    return Object.freeze({
      ...entry,
      platforms: ['windows'],
      optional: entry.optional.filter(id => supported.has(id)),
      ...override,
    })
  }),
)
if (windowsPlugins.length !== supported.size) throw new Error('Windows 插件清单与桌面登记不匹配')
planPlugins(windowsPlugins)
