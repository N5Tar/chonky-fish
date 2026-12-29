import { DESKTOP } from '../../../core/contracts/spec.js'
import { ERROR_CODES, scheduleError, toPublicError } from '../../../core/modules/schedule/schema.js'
import { normalizePlainWorkText, redactCompanionText } from '../work/algorithms/companion-handoff.js'
import { sameTarget } from '../../../core/modules/schedule/runs.js'

const policy = DESKTOP.scheduledTasks
const fields = ['title', 'prompt', 'recurrence', 'at', 'timezone', 'daysOfWeek', 'misfirePolicy']
const identity = ['id', 'version']
const actions = {
  list: [], runs: ['id'], projects: ['offset'], sessions: ['projectId', 'offset'],
  create: ['actor', 'target', ...fields], update: [...identity, 'target', ...fields],
  enable: identity, disable: identity, delete: identity, trial: [...identity, 'target'],
}

// 停用已生效而旧实例尚未退出时，不能仅凭 active 继续执行。
export function granted(catalog, id) {
  const row = catalog.plugins.find(plugin => plugin.id === id)
  return row?.enabled === true && row.status === 'active' && catalog.active.includes(id) &&
    row.requires.every(dep => granted(catalog, dep))
}

function check(valid) {
  if (!valid) throw scheduleError(ERROR_CODES.VALIDATION, '定时任务参数无效')
}

const string = value => typeof value === 'string' && !!value.trim()
const only = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).every(key => keys.includes(key))

function workTarget(target) {
  check(only(target, ['projectId', 'threadId', 'generation']) && string(target.projectId) &&
    (target.threadId == null || string(target.threadId)) &&
    (target.generation === undefined || (Number.isSafeInteger(target.generation) && target.generation >= 0)))
  return { projectId: target.projectId, threadId: target.threadId ?? null,
    ...(target.generation !== undefined && { generation: target.generation }) }
}

function validate(input) {
  const action = input?.action
  check(typeof action === 'string' && Object.hasOwn(actions, action) && only(input, ['action', ...actions[action]]))
  if (actions[action].includes('version')) check(Number.isSafeInteger(input.version) && input.version > 0)
  if (actions[action].includes('id') && (action !== 'runs' || input.id !== undefined)) check(string(input.id))
  if (action === 'sessions') check(string(input.projectId))
  if (input.offset !== undefined) check(Number.isSafeInteger(input.offset) && input.offset >= 0)
  if (action === 'trial' && !input.target?.projectId) {
    check(only(input.target, ['sessionId', 'epoch']) && string(input.target.sessionId) && string(input.target.epoch))
  }
  if (action === 'create' || action === 'update') {
    if (action === 'create') check(['yueyue', 'work'].includes(input.actor) && (input.actor === 'work') === !!input.target && ['title', 'prompt', 'recurrence', 'at'].every(k => string(input[k])))
    else check(input.target !== undefined || fields.some(k => Object.hasOwn(input, k)))
    if (input.target !== undefined) workTarget(input.target)
    for (const key of fields) {
      if (key !== 'daysOfWeek' && input[key] !== undefined) check(string(input[key]))
    }
    if (input.daysOfWeek !== undefined) check(Array.isArray(input.daysOfWeek) &&
      (action === 'update' || input.recurrence === 'weekly'))
  }
}

// 只有父进程控制管道持有该入口。没有对应的 HTTP 路由、模型工具或工作台命令。
export function scheduledTasksPlugin({ peer, hostContext: { catalog }, signal }) {
  const { service, getTarget, work, canWork } = peer('companion.schedule')
  const pending = new Set()
  async function execute(input, revision) {
    function authorize() {
      if (signal.aborted || !granted(catalog, policy.pluginId) ||
          !catalog.plugins.find(p => p.id === policy.pluginId).permissions.includes('schedule.manage')) {
        throw scheduleError(ERROR_CODES.DISABLED, '定时任务管理未授权')
      }
      if (revision !== catalog.revision) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '插件状态已变更')
    }
    authorize()
    validate(input)
    const { action, id, version, target } = input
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
      const { action: op, ...args } = input
      const data = await work(op, args)
      authorize()
      return { ok: true, action, ...data }
    }
    let item
    if (action !== 'create') {
      item = (await service.load()).items.find(row => row.id === id)
      if (!item) throw scheduleError(ERROR_CODES.NOT_FOUND, '定时任务不存在')
      if (item.version !== version) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '任务已变更')
    }
    const isWork = (item ?? input).actor === 'work'
    if (isWork && ['create', 'update', 'enable', 'trial'].includes(action)) {
      if (action === 'trial') {
        if (!item.enabled) throw scheduleError(ERROR_CODES.DISABLED, '任务已暂停')
        const expected = workTarget(target)
        check(sameTarget(item.target, expected) && expected.generation === item.target.generation)
      }
      if (input.prompt !== undefined) check(normalizePlainWorkText(input.prompt).ok)
      if (item?.pauseReason && action === 'enable') throw scheduleError(ERROR_CODES.INVALID_TARGET, '请重新选择工作目标')
      const selected = (action === 'create' || action === 'update') && target ? workTarget(target) : item.target
      const resolved = await work('resolve', { target: selected })
      authorize()
      if (!resolved.target) {
        if (selected === item?.target) await service.reconcile({ invalid: [{ id, version, reason: resolved.reason }] })
        throw scheduleError(ERROR_CODES.INVALID_TARGET, '工作目标不可用，请重新选择')
      }
      if (action === 'create' || action === 'update') {
        input = { ...input, ...(target && { target: resolved.target }) }
      }
    } else if (!isWork && target && (action !== 'trial' || target.projectId)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '月月任务不能指定工作目标')
    }
    const guard = () => {
      authorize()
      if (isWork && !['disable', 'delete'].includes(action) && !canWork()) throw scheduleError(ERROR_CODES.DISABLED)
    }
    if (action === 'trial') {
      return service.trial(id, version, row => {
        guard()
        if (isWork) return row.target
        const current = getTarget()
        if (!sameTarget(target, current)) throw scheduleError(ERROR_CODES.DISABLED, '面板会话已失效')
        return current
      })
    }
    if (action === 'create' || action === 'update') return service[action](input, guard)
    return service[action](id, version, guard)
  }

  function canDelegate() {
    return !signal.aborted && canWork() && granted(catalog, DESKTOP.work.companion.pluginId)
  }

  async function delegate(args, origin, current) {
    const revision = catalog.revision
    const guard = () => {
      if (!canDelegate() || !current() || catalog.revision !== revision) throw scheduleError(ERROR_CODES.DISABLED)
    }
    guard()
    check(only(args, ['projectRef', 'sessionRef', ...fields]))
    const { projectRef, sessionRef, ...schedule } = args
    for (const value of [schedule.prompt, schedule.title]) {
      check(typeof value === 'string' && redactCompanionText(value).text === value.replace(/\r\n?/g, '\n'))
    }
    const { target } = await work('delegate', { origin, projectRef, ...(sessionRef !== undefined && { sessionRef }) })
    guard()
    if (!target) throw scheduleError(ERROR_CODES.INVALID_TARGET)
    const input = { ...schedule, action: 'create', actor: 'work', target }
    validate(input)
    check(normalizePlainWorkText(input.prompt).ok)
    await service.create(input, guard, true)
    return { ok: true, data: { outcome: 'scheduled' } }
  }

  return {
    canDelegate, delegate,
    request(input, revision) {
      const operation = execute(input, revision)
      pending.add(operation)
      return operation.finally(() => pending.delete(operation))
    },
    close: () => Promise.allSettled(pending),
  }
}

export async function handleScheduledTaskCommand(host, command) {
  let requestId = null
  try {
    check(typeof command?.requestId === 'string' && command.requestId.length <= policy.requestIdChars &&
      /^[A-Za-z0-9_.:-]+$/.test(command.requestId))
    requestId = command.requestId
    check(only(command, ['type', 'requestId', 'revision', 'input']) && command.type === policy.command &&
      string(command.revision) && Buffer.byteLength(JSON.stringify(command)) <= policy.requestBytes)
    const manager = host.modules['scheduled-tasks']
    if (!manager) throw scheduleError(ERROR_CODES.DISABLED, '定时任务管理未启用')
    return { requestId, ...await manager.request(command.input, command.revision) }
  } catch (error) {
    return { requestId, ok: false, error: toPublicError(error) }
  }
}
