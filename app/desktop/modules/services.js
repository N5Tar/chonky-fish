import { installSchedule } from '../../shared/adapters/schedule/index.js'
import { installSkills } from '../../shared/adapters/skills/index.js'
import { installPerception } from '../../shared/adapters/perception/index.js'
import { installMigration } from '../../shared/adapters/migration/index.js'

// Keep the retired memory handbook on disk without advertising it as an active skill.
const desktopSkill = id => id !== 'memory'

export function schedulePlugin({ runtime, ctx, desktopResources, ready, getActiveSessionId }) {
  return installSchedule(ctx, {
    resources: desktopResources,
    getActiveSessionId,
    deliverer: runtime.deliver && getActiveSessionId ? { deliver: runtime.deliver } : null,
    ready,
  })
}

export function skillsPlugin({ ctx, resources, ready }) {
  return installSkills(ctx, { resources, ready, isVisible: desktopSkill })
}

export function perceptionPlugin({ ctx, resources, ready }) {
  return installPerception(ctx, { resources, ready })
}

export function migrationPlugin({ ctx, resources, ready, pluginVersion, perception }) {
  return installMigration(ctx, {
    resources, ready, pluginVersion,
    beforeExclusive: () => resources.waitForMigrationAccesses(),
    beforePublish: async () => {
      const service = perception?.getService?.()
      if (service) await service.suspendForMigration()
    },
    onExclusive: value => resources.setMigrationMaintenance(value),
    onCommitted: async () => { perception?.getService?.()?.adoptImportedPreference?.() },
  })
}
