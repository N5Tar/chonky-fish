import { DESKTOP } from '../../../core/contracts/spec.js'
import { ERROR_CODES, scheduleError, scheduleSource } from '../../../core/modules/schedule/schema.js'
import { needsWorkCheck } from '../../../core/modules/schedule/runs.js'
import { granted } from './scheduled-tasks.js'
import { installSchedule } from '../../shared/adapters/schedule/index.js'
import { installSkills } from '../../shared/adapters/skills/index.js'
import { installPerception } from '../../shared/adapters/perception/index.js'
import { installMigration } from '../../shared/adapters/migration/index.js'

// Keep the retired memory handbook on disk without advertising it as an active skill.
const desktopSkill = id => id !== 'memory'

export function schedulePlugin({ runtime, ctx, desktopResources, ready, getActiveSessionId, hostContext: { catalog }, scheduledWorkBridge, signal }) {
  const available = runtime.deliver && getActiveSessionId
  const canWork = () => scheduledWorkBridge && scheduledWorkBridge.ready !== false && !signal.aborted && granted(catalog, DESKTOP.scheduledTasks.pluginId) &&
    granted(catalog, 'work.workspace')
  async function work(op, args) {
    if (!canWork()) throw scheduleError(ERROR_CODES.DISABLED, '工作台或定时任务管理未启用')
    const result = await scheduledWorkBridge.call(op, args)
    if (op !== 'start' && !canWork()) throw scheduleError(ERROR_CODES.DISABLED, '工作台授权已变更')
    return result
  }
  async function inspectWork(doc) {
    if (!canWork()) return
    const items = doc.items.filter(item => item.actor === 'work' && item.enabled)
      .map(({ id, version, target }) => ({ id, version, target }))
    const runs = (doc.runs ?? []).filter(needsWorkCheck)
      .map(({ id, projectId, threadId, turnId }) => ({ id, projectId, threadId, turnId }))
    if (!items.length && !runs.length) return
    // 已删除任务仍可能有在途轮次。分批查询，避免大量历史绑定挤满控制管道。
    const changes = { invalid: [], finished: [] }
    do {
      const batch = await work('inspect', { items: items.splice(0), runs: runs.splice(0, DESKTOP.scheduledTasks.workPageSize) })
      changes.invalid.push(...batch.invalid)
      changes.finished.push(...batch.finished)
    } while (runs.length)
    return changes
  }
  function getTarget(item, run) {
    if (item?.actor === 'work') return scheduledWorkBridge?.ready === false && granted(catalog, 'work.workspace') &&
      granted(catalog, DESKTOP.scheduledTasks.pluginId) ? { ...item.target, busy: true } : item.target
    if (!available || signal.aborted || !granted(catalog, 'companion.schedule') ||
        !granted(catalog, 'companion.proactive')) return null
    if ((item?.source === 'owner' || run?.trigger === 'trial') && !granted(catalog, DESKTOP.scheduledTasks.pluginId)) return null
    const sessionId = getActiveSessionId()
    if (!sessionId || sessionId !== runtime.sessionId || !runtime.epoch) return null
    return { sessionId, epoch: runtime.epoch, busy: runtime.isRunning() }
  }
  const installation = installSchedule(ctx, {
    resources: desktopResources,
    getTarget,
    inspectWork: scheduledWorkBridge && inspectWork,
    dispatch: available || scheduledWorkBridge ? ({ item, fireId, target }) => {
      if (item.actor === 'work') {
        if (!canWork()) return { status: 'skipped', reason: 'disabled' }
        return work('start', { target, inputId: fireId, prompt: item.prompt })
      }
      return runtime.deliver(target.sessionId, item.prompt, {
        epoch: target.epoch, source: scheduleSource({ ...item, activeFireId: fireId }),
      })
    } : null,
    ready,
  })
  return { ...installation, getTarget, work, canWork }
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
