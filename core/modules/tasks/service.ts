export type TaskTerminalStatus = 'completed' | 'failed' | 'cancelled'
export type TaskStatus = 'accepted' | 'running' | 'stopping' | 'outcome-unknown' | TaskTerminalStatus
export type TaskCompletionScope = 'tool-invocation' | 'external-task'
export type TaskOperationKind = 'start' | 'cancel'

export interface TaskOwner {
  namespaceId: string
  conversationId: string
}

export interface TaskCommand {
  name: string
  args: Record<string, unknown>
}

export interface TaskOutcomeHint {
  notApplied?: boolean
  authoritative?: boolean
  status?: TaskTerminalStatus
}

export interface TaskResultShape {
  status?: string
  summary?: string
  text?: string
  steps?: number
  externalHandle?: unknown
  [key: string]: unknown
}

export interface TaskRecord {
  id: string
  operationId: string
  owner: TaskOwner
  sourceInputId: string
  adapter: string
  command: TaskCommand
  commandDigest?: unknown
  resources: string[]
  completionScope?: TaskCompletionScope
  status: TaskStatus
  version: number
  createdAt: number
  updatedAt: number
  summary?: string
  startedAt?: number
  finishedAt?: number | null
  cancelOperationId?: string
  externalHandle?: unknown
  progress?: unknown
  result?: TaskResultShape | null
  error?: string
}

export interface TaskOperationInput {
  id: string
  taskId: string
  kind?: TaskOperationKind
  owner: TaskOwner
  commandDigest: unknown
  createdAt?: number
}

export interface TaskOperationRecord {
  id: string
  taskId: string
  kind: string
  owner: TaskOwner
  commandDigest: unknown
  createdAt: number
  task: TaskRecord | null
}

export interface TaskNoticeSource {
  kind: 'chonkyfish-task-notice'
  taskId: string
  version: number
  ownerConversationId: string
  eventId: string
  sourceInputId: string
}

export interface TaskEvent {
  eventId: string
  taskId: string
  version: number
  type: string
  status: TaskStatus
  owner: TaskOwner
  sourceInputId: string
  summary: string
  createdAt: number
  source?: TaskNoticeSource
}

export interface TaskReceipt {
  taskId: string
  version: number
  status: TaskStatus
  duplicate: boolean
}

export type CreateTaskResult =
  | { duplicate: true; operation: TaskOperationRecord; task: TaskRecord | null }
  | { busy: true; resource?: string }
  | { duplicate: false; operation: TaskOperationInput; task: TaskRecord }

export type RecordCancelIntentResult =
  | { stale: true; task: TaskRecord | null }
  | { terminal: true; task: TaskRecord }
  | { duplicate: true; operation: TaskOperationRecord; task: TaskRecord }
  | { duplicate: false; operation: TaskOperationInput; task: TaskRecord }

export type TaskPatch = Partial<Omit<TaskRecord, 'id' | 'version'>>

export interface TaskRepository {
  namespaceId?: () => string
  createTask: (task: TaskRecord, operation: TaskOperationInput) => CreateTaskResult
  getTask: (id: string) => TaskRecord | null
  getOperation: (id: string) => TaskOperationRecord | null
  recordCancelIntent?: (input: { operation: TaskOperationInput; expectedVersion: number }) => RecordCancelIntentResult
  updateTask: (id: string, version: number, patch: TaskPatch, type: string) => TaskRecord | null
  listTasks: (owner: TaskOwner) => TaskRecord[]
  listAllTasks?: () => TaskRecord[]
  readEvents: (taskId: string, afterVersion?: number, limit?: number) => TaskEvent[]
  getPendingEvents?: () => TaskEvent[]
  markEventDelivered?: (eventId: string) => boolean
  close?: () => void
}

export interface TaskScopeContext {
  owner: TaskOwner
  command: TaskCommand
  operationId: string
}

export interface TaskExecuteInput {
  taskId: string
  operationId: string
  owner: TaskOwner
  sourceInputId: string
  command: TaskCommand
  resources: string[]
  signal: AbortSignal
  version: number
}

export interface TaskWatchInput {
  taskId: string
  operationId: string
  owner: TaskOwner
  sourceInputId: string
  command: TaskCommand
  externalHandle: unknown
  signal: AbortSignal
  onProgress: (detail: unknown) => void
}

export interface TaskCancelInput {
  taskId: string
  operationId: string
  owner: TaskOwner
  command: TaskCommand
  externalHandle: unknown
  signal: AbortSignal
}

export interface TaskRecoverInput {
  task: TaskRecord
  owner: TaskOwner
  operationId: string
}

export interface TaskRecoverEvidence {
  status?: string
  externalHandle?: unknown
  result?: TaskResultShape | null
  summary?: string
}

export interface TaskAdapter {
  completionScope?: TaskCompletionScope
  resolveCompletionScope?: (context: TaskScopeContext) => TaskCompletionScope | undefined
  deriveResources: (name: string, args: Record<string, unknown>, context: TaskScopeContext) => string[]
  execute: (input: TaskExecuteInput) => Promise<TaskResultShape | null | undefined>
  watch?: (input: TaskWatchInput) => Promise<TaskResultShape | null | undefined>
  cancel?: (input: TaskCancelInput) => Promise<{ stopped?: boolean; pending?: boolean } | null | undefined>
  recover?: (input: TaskRecoverInput) => Promise<TaskRecoverEvidence | null | undefined>
}

export interface TaskDeliveryAck {
  acknowledged?: boolean
}

export interface TaskServiceOptions<TTimer = ReturnType<typeof globalThis.setTimeout>> {
  repository: TaskRepository
  adapters?: Record<string, TaskAdapter>
  onEvent?: (event: TaskEvent) => TaskDeliveryAck | void | Promise<TaskDeliveryAck | void>
  now?: () => number
  uuid?: () => string
  maxCommandBytes?: number
  maxResources?: number
  maxList?: number
  setTimeoutFn?: (callback: () => void, delayMs: number) => TTimer
  clearTimeoutFn?: (timer: TTimer) => void
}

export interface TaskService {
  start: (input: { owner: TaskOwner; operationId: string; adapter: string; command: TaskCommand; sourceInputId: string }) => Promise<TaskReceipt>
  list: (input?: { owner?: TaskOwner; limit?: number }) => TaskRecord[]
  inspect: (input: { owner: TaskOwner; taskId: string }) => TaskRecord | null
  lookupOperation: (input: { owner: TaskOwner; operationId: string; adapter: string; command: TaskCommand; sourceInputId: string }) => TaskReceipt | null
  observe: (input: { owner: TaskOwner; taskId: string; afterVersion?: number; limit?: number }) => TaskEvent[]
  cancel: (input: { owner: TaskOwner; taskId: string; operationId: string; expectedVersion: number }) => Promise<TaskRecord>
  recover: () => Promise<TaskRecord[]>
  deliverPending: () => Promise<void>
  registerAdapter: (name: string, adapter: TaskAdapter) => () => void
  close: () => Promise<void>
}

interface TaskCodedError extends Error {
  code: string
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])
const ACTIVE_EXTERNAL: ReadonlySet<string> = new Set(['running', 'stopping'])
const SHUTDOWN_UNKNOWN: ReadonlySet<string> = new Set(['accepted', 'running', 'stopping'])
const COMPLETION_SCOPES: ReadonlySet<string> = new Set(['tool-invocation', 'external-task'])
const UTF8_ENCODER = new TextEncoder()

function stable(value: unknown): string {
  if (Array.isArray(value)) {
    let out = '['
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ','
      if (i in value) {
        const elem = stable(value[i])
        if (elem !== undefined) out += elem
      }
    }
    return out + ']'
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 0) return '{}'
    if (keys.length > 1) keys.sort()
    const record = value as Record<string, unknown>
    let out = '{'
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) out += ','
      out += JSON.stringify(keys[i]) + ':' + stable(record[keys[i]])
    }
    return out + '}'
  }
  return JSON.stringify(value)
}

function jsonShape(value: unknown): unknown {
  const encoded = JSON.stringify(value)
  return encoded === undefined ? null : JSON.parse(encoded)
}

const equalOwner = (a: TaskOwner | null | undefined, b: TaskOwner | null | undefined): boolean =>
  a?.namespaceId === b?.namespaceId && a?.conversationId === b?.conversationId

const isTerminalStatus = (value: unknown): value is TaskTerminalStatus =>
  typeof value === 'string' && TERMINAL.has(value)

const isCompletionScope = (value: unknown): value is TaskCompletionScope =>
  typeof value === 'string' && COMPLETION_SCOPES.has(value)

const error = (code: string): TaskCodedError => Object.assign(new Error(code), { code })

const errorText = (cause: unknown): string => {
  if (cause !== null && typeof cause === 'object' && 'message' in cause && cause.message != null) {
    return String(cause.message)
  }
  return String(cause)
}

const readTaskOutcome = (cause: unknown): TaskOutcomeHint | undefined => {
  if (cause === null || typeof cause !== 'object' || !('taskOutcome' in cause)) return undefined
  const value = cause.taskOutcome
  return value !== null && typeof value === 'object' ? value as TaskOutcomeHint : undefined
}

const cancelReceiptKey = (owner: TaskOwner | undefined, taskId: string, expectedVersion: number, operationId: string): string =>
  JSON.stringify([owner?.namespaceId, owner?.conversationId, taskId, expectedVersion, operationId])

/** Pure task lifecycle coordinator. Persistence and external capabilities are injected. */
export function createTaskService<TTimer = ReturnType<typeof globalThis.setTimeout>>({
  repository,
  adapters = {},
  onEvent = () => {},
  now = Date.now,
  uuid = () => globalThis.crypto.randomUUID(),
  maxCommandBytes = 65536,
  maxResources = 32,
  maxList = 100,
  setTimeoutFn,
  clearTimeoutFn,
}: TaskServiceOptions<TTimer>): TaskService {
  if (!repository) throw new TypeError('task repository required')
  let closed = false
  const controllers = new Map<string, AbortController>()
  const observers = new Set<string>()
  const dispatching = new Set<string>()
  const cancelControllers = new Map<string, AbortController>()
  const workers = new Set<Promise<void>>()
  const cancelReceipts = new Map<string, TaskRecord>()
  const pendingDeliveries = new Set<Promise<void>>()
  const inflightEvents = new Set<string>()
  let retryTimer: { stop: () => void } | null = null
  let retryDelayMs = 1000

  const ownAdapter = (name: string): TaskAdapter | undefined =>
    Object.hasOwn(adapters, name) ? adapters[name] : undefined

  const trackWorker = (worker: Promise<void>): void => {
    workers.add(worker)
    void worker.finally(() => workers.delete(worker))
  }

  function startRetryTimer(callback: () => void, delayMs: number): { stop: () => void } {
    if (setTimeoutFn) {
      const raw = setTimeoutFn(callback, delayMs)
      if (raw !== null && typeof raw === 'object' && 'unref' in raw && typeof raw.unref === 'function') raw.unref()
      return { stop: () => { clearTimeoutFn?.(raw) } }
    }
    const raw = globalThis.setTimeout(callback, delayMs)
    if (typeof raw === 'object' && raw !== null && 'unref' in raw && typeof raw.unref === 'function') raw.unref()
    return { stop: () => { globalThis.clearTimeout(raw) } }
  }

  function scheduleRetry(): void {
    if (closed || retryTimer !== null || typeof repository.getPendingEvents !== 'function') return
    if (repository.getPendingEvents().length === 0) return
    const delay = retryDelayMs
    retryDelayMs = Math.min(60000, retryDelayMs * 2)
    retryTimer = startRetryTimer(() => {
      retryTimer = null
      void Promise.resolve(api.deliverPending()).catch(() => scheduleRetry())
    }, delay)
  }

  async function deliver(event: TaskEvent): Promise<void> {
    if (typeof repository.getPendingEvents !== 'function') return
    if (inflightEvents.has(event.eventId)) return
    inflightEvents.add(event.eventId)
    const delivery = Promise.resolve().then(() => onEvent({
      ...event,
      source: {
        kind: 'chonkyfish-task-notice',
        taskId: event.taskId,
        version: event.version,
        ownerConversationId: event.owner.conversationId,
        eventId: event.eventId,
        sourceInputId: event.sourceInputId,
      },
    })).then(ack => {
      if (ack?.acknowledged === true) {
        repository.markEventDelivered?.(event.eventId)
        retryDelayMs = 1000
      } else scheduleRetry()
    }).catch(() => scheduleRetry()).finally(() => inflightEvents.delete(event.eventId))
    pendingDeliveries.add(delivery)
    await delivery
    pendingDeliveries.delete(delivery)
  }

  function owned(owner: TaskOwner, taskId: string): TaskRecord | null {
    const task = repository.getTask(taskId)
    if (!task || !equalOwner(task.owner, owner)) return null
    return task
  }

  function publish(task: TaskRecord, type: string, detail: Partial<TaskEvent> = {}): TaskEvent {
    const event: TaskEvent = {
      eventId: `${task.id}:v${task.version}`,
      taskId: task.id,
      version: task.version,
      sourceInputId: task.sourceInputId,
      owner: task.owner,
      type,
      status: task.status,
      summary: detail.summary ?? task.summary ?? '',
      createdAt: now(),
      ...detail,
    }
    void deliver(event)
    return event
  }

  function transition(task: TaskRecord, status: TaskStatus, patch: TaskPatch = {}, type: string = status): TaskRecord | null {
    const changed = repository.updateTask(task.id, task.version, { ...patch, status }, type)
    if (!changed) return repository.getTask(task.id)
    publish(changed, type, { summary: changed.summary })
    return changed
  }

  async function observeExternal(task: TaskRecord, adapter: TaskAdapter, handle: unknown, controller: AbortController): Promise<void> {
    if (observers.has(task.id)) return
    observers.add(task.id)
    const progress = (detail: unknown): void => {
      const latest = repository.getTask(task.id)
      if (!latest || !ACTIVE_EXTERNAL.has(latest.status)) return
      let normalized: unknown
      try { normalized = jsonShape(detail) } catch { return }
      if (stable(latest.progress) !== stable(normalized)) {
        transition(latest, latest.status, { progress: normalized, summary: typeof normalized === 'string' ? normalized : 'external task progress' }, 'task.progress')
      }
    }
    try {
      if (typeof adapter.watch !== 'function') {
        const latest = repository.getTask(task.id)
        if (latest && ACTIVE_EXTERNAL.has(latest.status)) {
          transition(latest, 'outcome-unknown', { summary: 'adapter has no authoritative completion observer' }, 'task.outcome-unknown')
        }
        return
      }
      const final = await adapter.watch({
        taskId: task.id, operationId: task.operationId, owner: task.owner, sourceInputId: task.sourceInputId,
        command: task.command, externalHandle: handle, signal: controller.signal, onProgress: progress,
      })
      if (closed) return
      const latest = repository.getTask(task.id)
      if (!latest || !ACTIVE_EXTERNAL.has(latest.status)) return
      const status: TaskStatus = isTerminalStatus(final?.status) ? final.status : 'outcome-unknown'
      transition(
        latest,
        status,
        {
          result: final ?? null,
          finishedAt: isTerminalStatus(status) ? now() : null,
          summary: final?.summary ?? (status === 'outcome-unknown' ? 'external task has no authoritative terminal result' : status),
        },
        `task.${status}`,
      )
    } catch (cause) {
      if (closed) return
      const latest = repository.getTask(task.id)
      if (latest && ACTIVE_EXTERNAL.has(latest.status)) {
        transition(latest, 'outcome-unknown', { error: errorText(cause), summary: 'external task observation failed; resource remains isolated' }, 'task.outcome-unknown')
      }
    } finally {
      observers.delete(task.id)
      if (controllers.get(task.id) === controller) controllers.delete(task.id)
    }
  }

  async function execute(task: TaskRecord, adapter: TaskAdapter): Promise<void> {
    if (closed) return
    const controller = new AbortController()
    controllers.set(task.id, controller)
    let current = repository.getTask(task.id)
    if (!current || current.status !== 'accepted') { controllers.delete(task.id); return }
    current = transition(current, 'running', { startedAt: now() }, 'task.started')
    if (!current) { controllers.delete(task.id); return }
    try {
      let result: TaskResultShape | null | undefined
      dispatching.add(task.id)
      try {
        result = await adapter.execute({
          taskId: task.id, operationId: task.operationId, owner: task.owner, sourceInputId: task.sourceInputId,
          command: task.command, resources: task.resources, signal: controller.signal, version: current.version,
        })
      } finally { dispatching.delete(task.id) }
      if (closed) return
      const latest = repository.getTask(task.id)
      if (!latest || !ACTIVE_EXTERNAL.has(latest.status)) return
      const completionScope: TaskCompletionScope = latest.completionScope ?? adapter.completionScope ?? 'tool-invocation'
      if (completionScope === 'external-task') {
        const accepted = transition(latest, latest.status, { externalHandle: result?.externalHandle ?? null, completionScope: 'external-task', summary: 'external task accepted; observing its actual status' }, 'task.external-accepted')
        if (!accepted) return
        trackWorker(observeExternal(accepted, adapter, result?.externalHandle, controller))
        const afterObserve = repository.getTask(task.id)
        if (afterObserve?.status === 'stopping' && afterObserve.cancelOperationId) void requestStop(afterObserve, adapter, afterObserve.cancelOperationId)
        return
      }
      if (completionScope !== latest.completionScope) transition(latest, latest.status, { completionScope }, 'task.scope')
      const forFinish = repository.getTask(task.id)
      if (!forFinish || !ACTIVE_EXTERNAL.has(forFinish.status)) return
      const status: TaskStatus = controller.signal.aborted ? 'outcome-unknown' : 'completed'
      transition(
        forFinish,
        status,
        {
          result: result ?? null,
          finishedAt: isTerminalStatus(status) ? now() : null,
          summary: status === 'completed' ? 'tool invocation completed' : 'cancellation could not be confirmed',
        },
        status === 'completed' ? 'task.completed' : 'task.outcome-unknown',
      )
    } catch (cause) {
      if (closed) return
      const latest = repository.getTask(task.id)
      if (!latest || !ACTIVE_EXTERNAL.has(latest.status)) return
      const declared = readTaskOutcome(cause)
      const status: TaskStatus = controller.signal.aborted ? 'outcome-unknown'
        : declared?.notApplied === true ? 'failed'
          : declared?.authoritative === true && isTerminalStatus(declared.status) ? declared.status
            : 'outcome-unknown'
      const summary = status === 'failed' && declared?.notApplied === true ? 'adapter proved the operation was not applied'
        : status === 'failed' ? 'adapter reported an authoritative terminal failure'
          : status === 'completed' ? 'adapter reported an authoritative terminal completion'
            : status === 'cancelled' ? 'adapter reported an authoritative terminal cancellation'
              : controller.signal.aborted ? 'cancellation outcome unknown' : 'dispatch outcome unknown; resource remains isolated'
      transition(latest, status, { error: errorText(cause), finishedAt: isTerminalStatus(status) ? now() : null, summary }, status === 'outcome-unknown' ? 'task.outcome-unknown' : `task.${status}`)
      if (status === 'outcome-unknown' && latest.cancelOperationId && (latest.completionScope ?? adapter.completionScope) === 'external-task') {
        const refreshed = repository.getTask(task.id)
        if (refreshed) void requestStop(refreshed, adapter, latest.cancelOperationId)
      }
    } finally { if (!observers.has(task.id)) controllers.delete(task.id) }
  }

  async function requestStop(task: TaskRecord, adapter: TaskAdapter | undefined, operationId: string): Promise<void> {
    if (closed) return
    const controller = new AbortController()
    cancelControllers.set(task.id, controller)
    try {
      if (task.status === 'accepted') {
        const latest = repository.getTask(task.id)
        if (latest?.status === 'stopping') transition(latest, 'cancelled', { finishedAt: now(), summary: 'cancelled before dispatch' }, 'task.cancelled')
        return
      }
      if (task.status === 'outcome-unknown' && task.cancelOperationId === operationId) {
        const latest = repository.getTask(task.id)
        if (latest?.status === 'outcome-unknown') transition(latest, 'stopping', { summary: 'resuming persisted cancellation after uncertain dispatch' }, 'task.cancel-resumed')
      }
      if (!adapter || typeof adapter.cancel !== 'function') return
      let latest = repository.getTask(task.id)
      if (!latest || latest.status !== 'stopping') return
      const externalTask = latest.completionScope === 'external-task' || adapter.completionScope === 'external-task'
      if (externalTask && !latest.externalHandle) {
        if (dispatching.has(task.id)) return
        let evidence: TaskRecoverEvidence | null | undefined
        try { evidence = await adapter.recover?.({ task: latest, owner: latest.owner, operationId: latest.operationId }) } catch {}
        if (closed) return
        latest = repository.getTask(task.id)
        if (!latest || latest.status !== 'stopping') return
        if (isTerminalStatus(evidence?.status)) {
          transition(
            latest,
            evidence.status,
            {
              externalHandle: evidence.externalHandle ?? null,
              result: evidence.result ?? null,
              finishedAt: now(),
              summary: evidence.summary ?? `external task ${evidence.status} after cancellation recovery`,
            },
            'task.recovered-terminal',
          )
          return
        }
        if (evidence?.status !== 'running' || !evidence.externalHandle) {
          transition(latest, 'outcome-unknown', { summary: 'cancellation could not recover an authoritative external handle' }, 'task.outcome-unknown')
          return
        }
        latest = transition(latest, 'stopping', { externalHandle: evidence.externalHandle, completionScope: 'external-task', summary: 'recovered external handle while cancellation is pending' }, 'task.cancel-recovered')
        if (!latest) return
        if (!controllers.has(task.id)) {
          const observerController = new AbortController()
          controllers.set(task.id, observerController)
          trackWorker(observeExternal(latest, adapter, evidence.externalHandle, observerController))
        }
      } else if (externalTask && !observers.has(task.id) && latest.externalHandle) {
        const observerController = new AbortController()
        controllers.set(task.id, observerController)
        trackWorker(observeExternal(latest, adapter, latest.externalHandle, observerController))
      }
      const result = await adapter.cancel({
        taskId: task.id, operationId, owner: latest.owner, command: latest.command,
        externalHandle: latest.externalHandle, signal: controller.signal,
      })
      latest = repository.getTask(task.id)
      const sameUnknownIntent = latest?.status === 'outcome-unknown' && latest.cancelOperationId === operationId
      if (!latest || (latest.status !== 'stopping' && !sameUnknownIntent)) return
      if (result?.stopped === true) {
        controllers.get(task.id)?.abort('adapter confirmed external stop')
        transition(latest, 'cancelled', { finishedAt: now(), summary: 'stopped' }, 'task.cancelled')
      }
      // Pending, rejected, or unconfirmed cancellation keeps the task stopping;
      // its execution/observer may still provide an authoritative result.
    } catch {
      // A cancellation RPC error is not proof that the request was rejected.
      // Keep observing under the existing lock until a task result is known.
    } finally {
      if (cancelControllers.get(task.id) === controller) cancelControllers.delete(task.id)
    }
  }

  const api: TaskService = {
    async start({ owner, operationId, adapter: adapterName, command, sourceInputId }) {
      if (closed) throw error('TASKS_CLOSED')
      if (!owner?.namespaceId || !owner?.conversationId || !operationId || !adapterName || !command || !sourceInputId) throw error('INVALID_TASK')
      const adapter = ownAdapter(adapterName)
      if (!adapter || typeof adapter.execute !== 'function' || typeof adapter.deriveResources !== 'function') throw error('ADAPTER_UNAVAILABLE')
      if (!command || typeof command.name !== 'string' || !command.name || !command.args || typeof command.args !== 'object' || Array.isArray(command.args)) throw error('INVALID_TASK_COMMAND')
      if (UTF8_ENCODER.encode(JSON.stringify(command)).byteLength > maxCommandBytes) throw error('COMMAND_TOO_LARGE')
      const commandDigest = stable([adapterName, command])
      const existing = repository.getOperation(operationId)
      if (existing) {
        if (!existing.task || !equalOwner(existing.task.owner, owner) || existing.commandDigest !== commandDigest || existing.task.sourceInputId !== sourceInputId) throw error('OPERATION_CONFLICT')
        return { taskId: existing.task.id, version: existing.task.version, status: existing.task.status, duplicate: true }
      }
      const scopeContext: TaskScopeContext = { owner, command, operationId }
      const completionScope = adapter.resolveCompletionScope?.(scopeContext) ?? adapter.completionScope ?? 'tool-invocation'
      if (!isCompletionScope(completionScope)) throw error('TASK_SCOPE_UNDECLARED')
      const resources = [...new Set(adapter.deriveResources(command.name, command.args ?? {}, scopeContext))].sort()
      if (resources.length > maxResources) throw error('TOO_MANY_RESOURCES')
      if (resources.some(resource => typeof resource !== 'string' || !resource || resource.length > 512)) throw error('INVALID_RESOURCE')
      const timestamp = now()
      const task: TaskRecord = {
        id: uuid(), operationId,
        owner: { namespaceId: owner.namespaceId, conversationId: owner.conversationId },
        sourceInputId, adapter: adapterName, command, commandDigest, resources, completionScope,
        status: 'accepted', version: 1, createdAt: timestamp, updatedAt: timestamp, summary: 'accepted',
      }
      const op: TaskOperationInput = { id: operationId, taskId: task.id, commandDigest, owner: task.owner, createdAt: timestamp, kind: 'start' }
      const created = repository.createTask(task, op)
      if ('busy' in created && created.busy) throw error('RESOURCE_BUSY')
      if ('duplicate' in created && created.duplicate) {
        if (!created.task || !equalOwner(created.task.owner, owner) || created.operation.commandDigest !== commandDigest || created.task.sourceInputId !== sourceInputId) throw error('OPERATION_CONFLICT')
        return { taskId: created.task.id, version: created.task.version, status: created.task.status, duplicate: true }
      }
      publish(task, 'task.accepted')
      queueMicrotask(() => { trackWorker(execute(task, adapter)) })
      return { taskId: task.id, version: task.version, status: task.status, duplicate: false }
    },
    list({ owner, limit = 50 } = {}) {
      if (!owner?.namespaceId || !owner?.conversationId) throw error('INVALID_OWNER')
      return repository.listTasks(owner).slice(0, Math.max(1, Math.min(maxList, limit)))
    },
    inspect({ owner, taskId }) { return owned(owner, taskId) },
    lookupOperation({ owner, operationId, adapter: adapterName, command, sourceInputId }) {
      const existing = repository.getOperation(operationId)
      if (!existing?.task || !equalOwner(existing.task.owner, owner)) return null
      const commandDigest = stable([adapterName, command])
      if (existing.commandDigest !== commandDigest || existing.task.sourceInputId !== sourceInputId) throw error('OPERATION_CONFLICT')
      return { taskId: existing.task.id, version: existing.task.version, status: existing.task.status, duplicate: true }
    },
    observe({ owner, taskId, afterVersion = 0, limit = 50 }) {
      if (!owned(owner, taskId)) return []
      const pageSize = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 50
      return repository.readEvents(taskId, afterVersion, pageSize).slice(0, pageSize)
    },
    async cancel({ owner, taskId, operationId, expectedVersion }) {
      const key = cancelReceiptKey(owner, taskId, expectedVersion, operationId)
      const cached = cancelReceipts.get(key)
      if (cached) return repository.getTask(taskId) ?? cached
      const task = owned(owner, taskId)
      if (!task) throw error('TASK_NOT_FOUND')
      if (!operationId || !Number.isSafeInteger(expectedVersion)) throw error('INVALID_CANCEL')
      if (TERMINAL.has(task.status)) return task
      const cancelDigest = stable(['cancel', taskId, expectedVersion])
      const existing = repository.getOperation(operationId)
      if (existing) {
        if (existing.kind !== 'cancel' || !existing.task || existing.task.id !== taskId || !equalOwner(existing.task.owner, owner) || existing.commandDigest !== cancelDigest) throw error('OPERATION_CONFLICT')
        cancelReceipts.set(key, existing.task)
        return existing.task
      }
      if (task.version !== expectedVersion) throw error('STALE_VERSION')
      const adapter = ownAdapter(task.adapter)
      if (typeof repository.recordCancelIntent !== 'function') throw error('ATOMIC_CANCEL_UNAVAILABLE')
      const operation: TaskOperationInput = { id: operationId, taskId, kind: 'cancel', owner, commandDigest: cancelDigest, createdAt: now() }
      const committed = repository.recordCancelIntent({ operation, expectedVersion })
      if ('stale' in committed && committed.stale) throw error('STALE_VERSION')
      if ('terminal' in committed && committed.terminal) return committed.task
      if ('duplicate' in committed && committed.duplicate) {
        const prior = committed.operation
        if (prior?.kind !== 'cancel' || prior.taskId !== taskId || !equalOwner(prior.owner, owner) || prior.commandDigest !== cancelDigest) throw error('OPERATION_CONFLICT')
        cancelReceipts.set(key, committed.task)
        return committed.task
      }
      const next = 'task' in committed ? committed.task : null
      if (!next || next.status !== 'stopping' || next.cancelOperationId !== operationId) throw error('ATOMIC_CANCEL_FAILED')
      publish(next, 'task.stopping', { summary: next.summary })
      cancelReceipts.set(key, next)
      queueMicrotask(() => { void requestStop(task, adapter, operationId) })
      return next
    },
    async recover() {
      // Never replay non-idempotent work. Reattach only when an adapter finds an existing external operation by its persisted identity.
      for (const task of repository.listAllTasks?.() ?? []) {
        if (TERMINAL.has(task.status)) continue
        const adapter = ownAdapter(task.adapter)
        let evidence: TaskRecoverEvidence | null | undefined
        try { evidence = await adapter?.recover?.({ task, owner: task.owner, operationId: task.operationId }) } catch {}
        const completionScope = task.completionScope ?? adapter?.completionScope ?? 'tool-invocation'
        if (evidence?.status === 'running' && evidence.externalHandle && completionScope === 'external-task' && adapter) {
          const resumedStatus: TaskStatus = task.cancelOperationId ? 'stopping' : 'running'
          const current = transition(task, resumedStatus, { externalHandle: evidence.externalHandle, completionScope: 'external-task', summary: task.cancelOperationId ? 'reconnected to existing external task; resuming persisted cancellation' : 'reconnected to existing external task after host restart' }, 'task.recovered')
          if (!current) continue
          const controller = new AbortController()
          controllers.set(task.id, controller)
          trackWorker(observeExternal(current, adapter, evidence.externalHandle, controller))
          if (task.cancelOperationId) void requestStop(current, adapter, task.cancelOperationId)
        } else if (isTerminalStatus(evidence?.status)) {
          transition(
            task,
            evidence.status,
            {
              externalHandle: evidence.externalHandle ?? task.externalHandle,
              result: evidence.result ?? null,
              finishedAt: now(),
              summary: evidence.summary ?? `external task ${evidence.status} after restart`,
            },
            'task.recovered-terminal',
          )
        } else if (task.status === 'outcome-unknown' && !task.cancelOperationId) {
          continue
        } else if (task.status === 'accepted') {
          transition(task, 'failed', { summary: 'host restarted before external dispatch; operation was not replayed', finishedAt: now() }, 'task.not-dispatched')
        } else if (task.status !== 'outcome-unknown') {
          transition(task, 'outcome-unknown', { summary: task.cancelOperationId ? 'host restarted; cancellation intent remains but no authoritative external operation was found' : 'host restarted; no authoritative external operation was found' }, 'task.recovery-unknown')
        }
      }
      return repository.listAllTasks?.() ?? []
    },
    async deliverPending() {
      if (retryTimer !== null) { retryTimer.stop(); retryTimer = null }
      for (const event of repository.getPendingEvents?.() ?? []) await deliver(event)
      if (repository.getPendingEvents?.().length) scheduleRetry()
    },
    registerAdapter(name, adapter) {
      if (closed) throw error('TASKS_CLOSED')
      if (!name || !adapter || typeof adapter.execute !== 'function' || typeof adapter.deriveResources !== 'function') throw error('INVALID_ADAPTER')
      if (Object.hasOwn(adapters, name)) throw error('ADAPTER_EXISTS')
      adapters[name] = adapter
      return () => { if (adapters[name] === adapter) delete adapters[name] }
    },
    async close() {
      if (closed) return
      closed = true
      for (const task of repository.listAllTasks?.() ?? []) {
        if (SHUTDOWN_UNKNOWN.has(task.status)) transition(task, 'outcome-unknown', { summary: 'host closed; external execution was not confirmed stopped' }, 'task.shutdown-unknown')
      }
      for (const controller of controllers.values()) controller.abort('host closing')
      for (const controller of cancelControllers.values()) controller.abort('host closing')
      if (retryTimer !== null) { retryTimer.stop(); retryTimer = null }
    },
  }
  return api
}
