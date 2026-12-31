import { DESKTOP } from '../../../core/contracts/spec.ts'
import { ERROR_CODES, scheduleError, toPublicError } from '../../../core/modules/schedule/schema.ts'
import { normalizePlainWorkText, redactCompanionText } from '../work/algorithms/companion-handoff.ts'
import { sameTarget } from '../../../core/modules/schedule/runs.ts'
import type {
  DispatchTarget,
  OwnerCheck,
  PanelTarget,
  ReconcileInput,
  ScheduleCreateInput,
  ScheduleDeleteResult,
  ScheduleDoc,
  ScheduleItem,
  ScheduleItemResult,
  ScheduleListResult,
  ScheduleRun,
  ScheduleUpdateInput,
  WorkTarget,
} from '../../../core/modules/schedule/types.ts'

const policy = DESKTOP.scheduledTasks
const fields = ['title', 'prompt', 'recurrence', 'at', 'timezone', 'daysOfWeek', 'misfirePolicy'] as const
const identity = ['id', 'version'] as const
const actions = {
  list: [],
  runs: ['id'],
  projects: ['offset'],
  sessions: ['projectId', 'offset'],
  create: ['actor', 'target', ...fields],
  update: [...identity, 'target', ...fields],
  enable: identity,
  disable: identity,
  delete: identity,
  trial: [...identity, 'target'],
} as const satisfies Record<string, readonly string[]>
type ActionName = keyof typeof actions
const actionFieldSets = new Map<string, ReadonlySet<string>>(
  Object.entries(actions).map(([name, keys]) => [name, new Set(keys)]),
)
const actionAllowedKeys = new Map<string, ReadonlySet<string>>(
  Object.entries(actions).map(([name, keys]) => [name, new Set(['action', ...keys])]),
)
const WORK_TARGET_KEYS: ReadonlySet<string> = new Set(['projectId', 'threadId', 'generation'])
const PANEL_TARGET_KEYS: ReadonlySet<string> = new Set(['sessionId', 'epoch'])
const DELEGATE_KEYS: ReadonlySet<string> = new Set(['projectRef', 'sessionRef', ...fields])
const COMMAND_KEYS: ReadonlySet<string> = new Set(['type', 'requestId', 'revision', 'input'])
const WORK_CHECK_ACTIONS: ReadonlySet<string> = new Set(['create', 'update', 'enable', 'trial'])
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]+$/

export interface PluginCatalogEntry {
  id: string
  enabled?: boolean
  status?: string
  requires: readonly string[]
  permissions: readonly string[]
}

export interface PluginCatalog {
  revision: string
  active: readonly string[]
  plugins: readonly PluginCatalogEntry[]
}

interface WorkTargetInput {
  projectId: string
  threadId: string | null
  generation?: number
}

interface ValidatedCommandInput extends Record<string, unknown> {
  action: ActionName
  id?: string
  version?: number
  target?: Record<string, unknown>
  actor?: unknown
  prompt?: unknown
  title?: unknown
  recurrence?: unknown
  offset?: number
  projectId?: string
}

export interface ScheduledTasksPeer {
  service: {
    managedList(): Promise<ScheduleListResult>
    managedRuns(): Promise<ScheduleRun[]>
    load(): Promise<ScheduleDoc>
    reconcile(result: ReconcileInput): Promise<void>
    create(input: ScheduleCreateInput, checkOwner?: OwnerCheck, delegated?: boolean): Promise<ScheduleItemResult>
    update(input: ScheduleUpdateInput, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
    enable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
    disable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
    delete(id: unknown, version?: number, checkOwner?: OwnerCheck): Promise<ScheduleDeleteResult>
    trial(
      id: string,
      version: number,
      check: (item: ScheduleItem) => DispatchTarget | null | undefined,
    ): Promise<{ ok: true; action: 'trial'; run: ScheduleRun | undefined }>
  }
  getTarget(): PanelTarget | null
  work(op: string, args: Record<string, unknown>): Promise<Record<string, unknown> & { target?: WorkTarget; reason?: string }>
  canWork(): boolean
}

export interface ScheduledTasksPluginOptions {
  peer(id: string): ScheduledTasksPeer
  hostContext: { catalog: PluginCatalog }
  signal: AbortSignal
}

export interface ScheduledTasksManager {
  canDelegate(): boolean
  delegate(args: unknown, origin: unknown, current: () => boolean): Promise<{ ok: true; data: { outcome: 'scheduled' } }>
  request(input: unknown, revision: string): Promise<Record<string, unknown>>
  close(): Promise<PromiseSettledResult<Record<string, unknown>>[]>
}

export interface ScheduledTaskCommandHost {
  modules: { 'scheduled-tasks'?: ScheduledTasksManager }
}

// 停用已生效而旧实例尚未退出时，不能仅凭 active 继续执行。
export function granted(catalog: PluginCatalog, id: string): boolean {
  const row = catalog.plugins.find(plugin => plugin.id === id)
  return row?.enabled === true && row.status === 'active' && catalog.active.includes(id) &&
    row.requires.every(dep => granted(catalog, dep))
}

function check(valid: unknown): asserts valid {
  if (!valid) throw scheduleError(ERROR_CODES.VALIDATION, '定时任务参数无效')
}

const isNonBlank = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())

function only(value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => keys.has(key))
}

function workTarget(target: unknown): WorkTargetInput {
  check(
    only(target, WORK_TARGET_KEYS) && isNonBlank(target.projectId) &&
    (target.threadId == null || isNonBlank(target.threadId)) &&
    (target.generation === undefined || (typeof target.generation === 'number' && Number.isSafeInteger(target.generation) && target.generation >= 0)),
  )
  return {
    projectId: target.projectId,
    threadId: target.threadId == null ? null : target.threadId,
    ...(typeof target.generation === 'number' && { generation: target.generation }),
  }
}

function validate(input: unknown): asserts input is ValidatedCommandInput {
  const action = input !== null && typeof input === 'object' ? (input as { action?: unknown }).action : undefined
  const allowed = typeof action === 'string' ? actionAllowedKeys.get(action) : undefined
  const required = typeof action === 'string' ? actionFieldSets.get(action) : undefined
  check(allowed && required && only(input, allowed))
  if (required.has('version')) check(typeof input.version === 'number' && Number.isSafeInteger(input.version) && input.version > 0)
  if (required.has('id') && (action !== 'runs' || input.id !== undefined)) check(isNonBlank(input.id))
  if (action === 'sessions') check(isNonBlank(input.projectId))
  if (input.offset !== undefined) check(typeof input.offset === 'number' && Number.isSafeInteger(input.offset) && input.offset >= 0)
  if (action === 'trial') {
    const target = input.target as { projectId?: unknown } | undefined
    if (!target?.projectId) {
      check(only(input.target, PANEL_TARGET_KEYS) && isNonBlank(input.target.sessionId) && isNonBlank(input.target.epoch))
    }
  }
  if (action === 'create' || action === 'update') {
    if (action === 'create') {
      check(
        (input.actor === 'yueyue' || input.actor === 'work') &&
        (input.actor === 'work') === Boolean(input.target) &&
        isNonBlank(input.title) && isNonBlank(input.prompt) && isNonBlank(input.recurrence) && isNonBlank(input.at),
      )
    } else {
      check(input.target !== undefined || fields.some(k => Object.hasOwn(input, k)))
    }
    if (input.target !== undefined) workTarget(input.target)
    for (const key of fields) {
      if (key !== 'daysOfWeek' && input[key] !== undefined) check(isNonBlank(input[key]))
    }
    if (input.daysOfWeek !== undefined) {
      check(Array.isArray(input.daysOfWeek) && (action === 'update' || input.recurrence === 'weekly'))
    }
  }
}

// 只有父进程控制管道持有该入口。没有对应的 HTTP 路由、模型工具或工作台命令。
export function scheduledTasksPlugin({ peer, hostContext: { catalog }, signal }: ScheduledTasksPluginOptions): ScheduledTasksManager {
  const { service, getTarget, work, canWork } = peer('companion.schedule')
  const pending = new Set<Promise<Record<string, unknown>>>()

  async function execute(rawInput: unknown, revision: string): Promise<Record<string, unknown>> {
    function authorize(): void {
      const entry = catalog.plugins.find(p => p.id === policy.pluginId)
      if (signal.aborted || !entry || !granted(catalog, policy.pluginId) || !entry.permissions.includes('schedule.manage')) {
        throw scheduleError(ERROR_CODES.DISABLED, '定时任务管理未授权')
      }
      if (revision !== catalog.revision) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '插件状态已变更')
    }
    authorize()
    validate(rawInput)
    const input = rawInput
    const { action, id, version, target } = input
    let resolvedTarget: WorkTarget | undefined
    if (action === 'list') {
      const result = await service.managedList()
      authorize()
      const current = getTarget()
      return { ...result, target: current ? { sessionId: current.sessionId, epoch: current.epoch } : null }
    }
    if (action === 'runs') {
      const runs = await service.managedRuns()
      authorize()
      return { ok: true, action, runs: runs.filter(run => !id || run.taskId === id).reverse() }
    }
    if (action === 'projects' || action === 'sessions') {
      const { action: _op, ...args } = input
      const data = await work(action, args)
      authorize()
      return { ok: true, action, ...data }
    }
    let item: ScheduleItem | undefined
    if (action !== 'create') {
      item = (await service.load()).items.find(row => row.id === id)
      if (!item) throw scheduleError(ERROR_CODES.NOT_FOUND, '定时任务不存在')
      if (item.version !== version) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '任务已变更')
    }
    const isWork = (item ?? input).actor === 'work'
    if (isWork && WORK_CHECK_ACTIONS.has(action)) {
      if (action === 'trial') {
        if (!item || !item.enabled || item.actor !== 'work') throw scheduleError(ERROR_CODES.DISABLED, '任务已暂停')
        const expected = workTarget(target)
        check(sameTarget(item.target, expected) && expected.generation === item.target.generation)
      }
      if (input.prompt !== undefined) check(typeof input.prompt === 'string' && normalizePlainWorkText(input.prompt).ok)
      if (item?.pauseReason && action === 'enable') throw scheduleError(ERROR_CODES.INVALID_TARGET, '请重新选择工作目标')
      let selected: WorkTargetInput
      if ((action === 'create' || action === 'update') && target) {
        selected = workTarget(target)
      } else {
        check(item?.actor === 'work')
        selected = item.target
      }
      const resolved = await work('resolve', { target: selected })
      authorize()
      if (!resolved.target) {
        if (item && selected === item.target) {
          await service.reconcile({ invalid: [{ id: id as string, version: version as number, reason: resolved.reason ?? '' }] })
        }
        throw scheduleError(ERROR_CODES.INVALID_TARGET, '工作目标不可用，请重新选择')
      }
      if (action === 'create' || action === 'update') {
        if (target) resolvedTarget = resolved.target
      }
    } else if (!isWork && target && (action !== 'trial' || target.projectId)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '月月任务不能指定工作目标')
    }
    const guard: OwnerCheck = () => {
      authorize()
      if (isWork && action !== 'disable' && action !== 'delete' && !canWork()) throw scheduleError(ERROR_CODES.DISABLED)
    }
    if (action === 'trial') {
      return {
        ...(await service.trial(id as string, version as number, row => {
          guard()
          if (isWork) return row.target
          const current = getTarget()
          if (!sameTarget(target, current)) throw scheduleError(ERROR_CODES.DISABLED, '面板会话已失效')
          return current
        })),
      }
    }
    if (action === 'create') {
      const payload = resolvedTarget ? { ...input, target: resolvedTarget } : input
      return { ...(await service.create(payload as ScheduleCreateInput, guard)) }
    }
    if (action === 'update') {
      const payload = resolvedTarget ? { ...input, target: resolvedTarget } : input
      return { ...(await service.update(payload as ScheduleUpdateInput, guard)) }
    }
    if (action === 'enable') return { ...(await service.enable(id, version, guard)) }
    if (action === 'disable') return { ...(await service.disable(id, version, guard)) }
    return { ...(await service.delete(id, version, guard)) }
  }

  function canDelegate(): boolean {
    return !signal.aborted && canWork() && granted(catalog, DESKTOP.work.companion.pluginId)
  }

  async function delegate(
    args: unknown,
    origin: unknown,
    current: () => boolean,
  ): Promise<{ ok: true; data: { outcome: 'scheduled' } }> {
    const revision = catalog.revision
    const guard: OwnerCheck = () => {
      if (!canDelegate() || !current() || catalog.revision !== revision) throw scheduleError(ERROR_CODES.DISABLED)
    }
    guard()
    check(only(args, DELEGATE_KEYS))
    const { projectRef, sessionRef, ...schedule } = args
    for (const value of [schedule.prompt, schedule.title]) {
      check(typeof value === 'string' && redactCompanionText(value).text === value.replace(/\r\n?/g, '\n'))
    }
    const { target } = await work('delegate', { origin, projectRef, ...(sessionRef !== undefined && { sessionRef }) })
    guard()
    if (!target) throw scheduleError(ERROR_CODES.INVALID_TARGET)
    const input = { ...schedule, action: 'create', actor: 'work', target }
    validate(input)
    check(typeof input.prompt === 'string' && normalizePlainWorkText(input.prompt).ok)
    await service.create(input as ScheduleCreateInput, guard, true)
    return { ok: true, data: { outcome: 'scheduled' } }
  }

  return {
    canDelegate,
    delegate,
    request(input: unknown, revision: string): Promise<Record<string, unknown>> {
      const operation = execute(input, revision)
      pending.add(operation)
      return operation.finally(() => pending.delete(operation))
    },
    close: () => Promise.allSettled(pending),
  }
}

export async function handleScheduledTaskCommand(host: ScheduledTaskCommandHost, command: unknown): Promise<Record<string, unknown>> {
  let requestId: string | null = null
  try {
    const rawId = command !== null && typeof command === 'object' ? (command as { requestId?: unknown }).requestId : undefined
    check(typeof rawId === 'string' && rawId.length <= policy.requestIdChars && REQUEST_ID_RE.test(rawId))
    requestId = rawId
    check(
      only(command, COMMAND_KEYS) && command.type === policy.command &&
      isNonBlank(command.revision) && Buffer.byteLength(JSON.stringify(command)) <= policy.requestBytes,
    )
    const manager = host.modules['scheduled-tasks']
    if (!manager) throw scheduleError(ERROR_CODES.DISABLED, '定时任务管理未启用')
    return { requestId, ...(await manager.request(command.input, command.revision)) }
  } catch (error: unknown) {
    return { requestId, ok: false, error: toPublicError(error) }
  }
}
