import { DESKTOP } from '../../../core/contracts/spec.ts'
import { needsWorkCheck } from '../../../core/modules/schedule/runs.ts'
import { ERROR_CODES, scheduleError, scheduleSource } from '../../../core/modules/schedule/schema.ts'
import type {
  DispatchTarget,
  ReconcileFinishedEntry,
  ReconcileInput,
  ReconcileInvalidEntry,
  ScheduleDoc,
  ScheduleItem,
  ScheduleRun,
} from '../../../core/modules/schedule/types.ts'
import type { WorkDispatchResult } from '../../shared/adapters/schedule/host.ts'
import { installMigration, type InstallMigrationPorts, type InstallMigrationResources } from '../../shared/adapters/migration/index.ts'
import { installPerception, type PerceptionPorts, type PerceptionResourcesPort } from '../../shared/adapters/perception/index.ts'
import {
  installSchedule,
  type InstalledSchedule,
  type SchedulePorts,
  type ScheduleResourcesPort,
} from '../../shared/adapters/schedule/index.ts'
import { installSkills, type SkillsPorts, type SkillsResourcesPort } from '../../shared/adapters/skills/index.ts'
import { granted, type PluginCatalog } from './scheduled-tasks.ts'

// Keep the retired memory handbook on disk without advertising it as an active skill.
const desktopSkill = (id: string): boolean => id !== 'memory'

export interface ScheduledWorkBridgePort {
  readonly ready?: boolean
  call(op: string, args: object): Promise<unknown>
}

export interface SchedulePluginRuntime {
  readonly sessionId?: string
  readonly epoch?: string
  isRunning(): boolean
  deliver?(sessionId: string, text: string, options: { readonly epoch?: string; readonly source: object }): Promise<{ readonly ok: boolean; readonly error?: string; readonly messageId?: string; readonly sessionId?: string }>
}

export interface SchedulePluginOptions {
  readonly runtime: SchedulePluginRuntime
  readonly ctx: SchedulePorts
  readonly desktopResources: ScheduleResourcesPort
  readonly ready?: Promise<unknown>
  readonly getActiveSessionId?: (() => string | null) | null
  readonly hostContext: { readonly catalog: PluginCatalog }
  readonly scheduledWorkBridge?: ScheduledWorkBridgePort | null
  readonly signal: AbortSignal
}

interface InspectBatchResult {
  readonly invalid: ReconcileInput['invalid']
  readonly finished: ReconcileInput['finished']
}

function asInspectBatch(value: unknown): InspectBatchResult {
  if (!value || typeof value !== 'object') return { invalid: [], finished: [] }
  const record = value as { readonly invalid?: unknown; readonly finished?: unknown }
  return {
    invalid: Array.isArray(record.invalid) ? record.invalid : [],
    finished: Array.isArray(record.finished) ? record.finished : [],
  }
}

function asWorkDispatchStatus(value: unknown): WorkDispatchResult['status'] {
  switch (value) {
    case 'accepted':
    case 'queued':
    case 'skipped':
    case 'failed':
      return value
    default:
      return undefined
  }
}

function asWorkDispatchResult(value: unknown): WorkDispatchResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as {
    readonly status?: unknown
    readonly inputId?: unknown
    readonly projectId?: unknown
    readonly threadId?: unknown
    readonly turnId?: unknown
    readonly startedAt?: unknown
    readonly reason?: unknown
  }
  const status = asWorkDispatchStatus(record.status)
  return {
    ...(status !== undefined && { status }),
    ...(typeof record.inputId === 'string' && { inputId: record.inputId }),
    ...(typeof record.projectId === 'string' && { projectId: record.projectId }),
    ...(typeof record.threadId === 'string' && { threadId: record.threadId }),
    ...(typeof record.turnId === 'string' && { turnId: record.turnId }),
    ...(typeof record.startedAt === 'string' && { startedAt: record.startedAt }),
    ...(typeof record.reason === 'string' && { reason: record.reason }),
  }
}

export function schedulePlugin({
  runtime,
  ctx,
  desktopResources,
  ready,
  getActiveSessionId,
  hostContext: { catalog },
  scheduledWorkBridge,
  signal,
}: SchedulePluginOptions): InstalledSchedule & {
  getTarget(item?: ScheduleItem, run?: ScheduleRun): DispatchTarget | null
  work(op: string, args: object): Promise<unknown>
  canWork(): boolean
} {
  const available = Boolean(runtime.deliver && getActiveSessionId)
  const canWork = (): boolean => Boolean(
    scheduledWorkBridge
      && scheduledWorkBridge.ready !== false
      && !signal.aborted
      && granted(catalog, DESKTOP.scheduledTasks.pluginId)
      && granted(catalog, 'work.workspace'),
  )

  async function work(op: string, args: object): Promise<unknown> {
    if (!canWork() || !scheduledWorkBridge) throw scheduleError(ERROR_CODES.DISABLED, '工作台或定时任务管理未启用')
    const result = await scheduledWorkBridge.call(op, args)
    if (op !== 'start' && !canWork()) throw scheduleError(ERROR_CODES.DISABLED, '工作台授权已变更')
    return result
  }

  async function inspectWork(doc: ScheduleDoc): Promise<ReconcileInput | undefined> {
    if (!canWork()) return undefined
    const items = doc.items
      .filter(item => item.actor === 'work' && item.enabled)
      .map(({ id, version, target }) => ({ id, version, target }))
    const runs = (doc.runs ?? [])
      .filter(needsWorkCheck)
      .map(({ id, projectId, threadId, turnId }) => ({ id, projectId, threadId, turnId }))
    if (!items.length && !runs.length) return undefined
    // 已删除任务仍可能有在途轮次。分批查询，避免大量历史绑定挤满控制管道。
    const pageSize = DESKTOP.scheduledTasks.workPageSize
    const invalid: ReconcileInvalidEntry[] = []
    const finished: ReconcileFinishedEntry[] = []
    let offset = 0
    do {
      const batch = asInspectBatch(await work('inspect', {
        items: offset === 0 ? items : [],
        runs: runs.slice(offset, offset + pageSize),
      }))
      if (batch.invalid) invalid.push(...batch.invalid)
      if (batch.finished) finished.push(...batch.finished)
      offset += pageSize
    } while (offset < runs.length)
    return { invalid, finished }
  }

  function getTarget(item?: ScheduleItem, run?: ScheduleRun): DispatchTarget | null {
    if (item?.actor === 'work') {
      return scheduledWorkBridge?.ready === false
        && granted(catalog, 'work.workspace')
        && granted(catalog, DESKTOP.scheduledTasks.pluginId)
        ? { ...item.target, busy: true }
        : item.target
    }
    if (!available || !getActiveSessionId || signal.aborted || !granted(catalog, 'companion.schedule') ||
        !granted(catalog, 'companion.proactive')) return null
    if ((item?.source === 'owner' || run?.trigger === 'trial') && !granted(catalog, DESKTOP.scheduledTasks.pluginId)) return null
    const sessionId = getActiveSessionId()
    if (!sessionId || sessionId !== runtime.sessionId || !runtime.epoch) return null
    return { sessionId, epoch: runtime.epoch, busy: runtime.isRunning() }
  }

  const readyVoid = ready ? ready.then(() => undefined) : undefined
  const deliver = runtime.deliver
  const installation = installSchedule(ctx, {
    resources: desktopResources,
    getTarget,
    inspectWork: scheduledWorkBridge ? inspectWork : null,
    dispatch: available || scheduledWorkBridge ? async ({ item, fireId, target }) => {
      if (item.actor === 'work') {
        if (!canWork()) return { status: 'skipped', reason: 'disabled' }
        return asWorkDispatchResult(await work('start', { target, inputId: fireId, prompt: item.prompt }))
      }
      if (!deliver || !target || !('sessionId' in target)) return { status: 'skipped', reason: 'no_session' }
      return deliver(target.sessionId, item.prompt, {
        epoch: target.epoch,
        source: scheduleSource({ ...item, activeFireId: fireId }),
      })
    } : null,
    ready: readyVoid,
  })
  return { ...installation, getTarget, work, canWork }
}

export interface SkillsPluginOptions {
  readonly ctx: SkillsPorts
  readonly resources: SkillsResourcesPort
  readonly ready?: Promise<unknown>
}

export interface PerceptionPluginOptions {
  readonly ctx: PerceptionPorts
  readonly resources: PerceptionResourcesPort
  readonly ready?: Promise<unknown>
}

export function skillsPlugin({ ctx, resources, ready }: SkillsPluginOptions): unknown {
  return installSkills(ctx, { resources, ready: ready ? ready.then(() => undefined) : undefined, isVisible: desktopSkill })
}

export function perceptionPlugin({ ctx, resources, ready }: PerceptionPluginOptions): unknown {
  return installPerception(ctx, { resources, ready: ready ? ready.then(() => undefined) : undefined })
}

export interface MigrationPluginOptions {
  readonly ctx: InstallMigrationPorts
  readonly resources: InstallMigrationResources & {
    waitForMigrationAccesses(): Promise<unknown>
    setMigrationMaintenance(value: boolean): void
  }
  readonly ready?: Promise<unknown>
  readonly pluginVersion?: string
  readonly perception?: {
    getService?(): {
      suspendForMigration(): Promise<unknown>
      adoptImportedPreference?(): unknown
    } | null | undefined
  } | null
}

export function migrationPlugin({ ctx, resources, ready, pluginVersion, perception }: MigrationPluginOptions): unknown {
  return installMigration(ctx, {
    resources,
    ready: ready ? ready.then(() => undefined) : undefined,
    pluginVersion,
    beforeExclusive: () => resources.waitForMigrationAccesses(),
    beforePublish: async () => {
      const service = perception?.getService?.()
      if (service) await service.suspendForMigration()
    },
    onExclusive: (value: boolean) => resources.setMigrationMaintenance(value),
    onCommitted: async () => { perception?.getService?.()?.adoptImportedPreference?.() },
  })
}
