/**
 * installSchedule：工具 + HTTP + 装甲。
 */

import { createScheduleRepository } from '../../storage/schedule/repository.ts'
import { platform } from '../../platform/index.ts'
import {
  createScheduleService,
  createFishScheduleTool,
  bindScheduleToolRunner,
} from '../../../../core/modules/schedule/index.ts'
import type {
  DispatchTarget,
  OwnerCheck,
  ReconcileInput,
  RunTargetGetter,
  ScheduleCreateInput,
  ScheduleDeleteResult,
  ScheduleDoc,
  ScheduleItem,
  ScheduleItemResult,
  ScheduleListOptions,
  ScheduleListResult,
  ScheduleRun,
  ScheduleUpdateInput,
} from '../../../../core/modules/schedule/types.ts'
import { createScheduleHost, readActiveSessionId } from './host.ts'
import type { ScheduleDeliverFn, ScheduleDispatchFn, ScheduleHost, ScheduleInspectWorkFn, ScheduleLogger } from './host.ts'
import { handleScheduleRequest } from './http.ts'

// 桌面端已有产品根进程锁。这里防止同一进程在旧宿主排空前再次装配该文件。
const scanningPaths = new Set<string>()

export interface ScheduleResponseLike {
  writeHead(status: number, headers: Record<string, string>): void
  end(body?: string): void
}

export interface ScheduleRequestLike {
  method?: string
}

export interface SchedulePorts {
  tools: { register(tool: ReturnType<typeof createFishScheduleTool>): () => void }
  webServer: {
    register(route: {
      kind: 'exact'
      path: string
      handler: (request: ScheduleRequestLike, response: ScheduleResponseLike) => void
    }): () => void
  }
  logger?: ScheduleLogger
}

export interface ScheduleResourcesPort {
  paths: { schedule: string; proactive: string }
  routes: { schedule: string }
  withMigrationRead?: <T>(fn: () => Promise<T>) => Promise<T>
  withMigrationWrite?: <T>(fn: () => Promise<T>) => Promise<T>
}

export interface InstallScheduleOptions {
  resources: ScheduleResourcesPort
  deliverer?: { deliver: ScheduleDeliverFn } | null
  dispatch?: ScheduleDispatchFn | null
  getTarget?: RunTargetGetter
  inspectWork?: ScheduleInspectWorkFn | null
  now?: () => number
  getActiveSessionId?: (() => string | null) | null
  ready?: Promise<unknown>
  logger?: ScheduleLogger
}

export interface InstalledScheduleService {
  list(options?: ScheduleListOptions): Promise<ScheduleListResult>
  managedList(): Promise<ScheduleListResult>
  managedRuns(): Promise<ScheduleRun[]>
  reconcile(result: ReconcileInput): Promise<void>
  load(): Promise<ScheduleDoc>
  create(input: ScheduleCreateInput, checkOwner?: OwnerCheck, delegated?: boolean): Promise<ScheduleItemResult>
  update(input: ScheduleUpdateInput, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  delete(id: unknown, version?: number, checkOwner?: OwnerCheck): Promise<ScheduleDeleteResult>
  enable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  disable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  trial(
    id: string,
    version: number,
    check: (item: ScheduleItem) => DispatchTarget | null | undefined,
  ): Promise<{ ok: true; action: 'trial'; run: ScheduleRun | undefined }>
}

export interface InstalledSchedule {
  service: InstalledScheduleService
  host: ScheduleHost | null
  close(): Promise<PromiseSettledResult<unknown>[]>
}

function warnSafely(log: ScheduleLogger | undefined, ...args: unknown[]): void {
  try {
    log?.warn?.(...args)
  } catch {
    /* ignore */
  }
}

export function installSchedule(
  ports: SchedulePorts,
  { resources, deliverer, dispatch, getTarget, inspectWork, getActiveSessionId, now, ready, logger }: InstallScheduleOptions,
): InstalledSchedule {
  const path = resources.paths.schedule
  const ownsSchedule = Boolean(dispatch || deliverer || getTarget)
  if (ownsSchedule && scanningPaths.has(path)) throw new Error('日程扫描器已启动或正在关闭')
  const repository = createScheduleRepository({
    path,
    syncDirectory: platform.syncDirectory,
    withMigrationRead: resources.withMigrationRead,
    withMigrationWrite: resources.withMigrationWrite,
  })
  const log = logger || ports.logger
  const inner = createScheduleService({
    repository,
    now,
    trackRuns: Boolean(getTarget),
    warn: (...args) => warnSafely(log, ...args),
  })
  let host: ScheduleHost | null = null
  let closing: Promise<PromiseSettledResult<unknown>[]> | undefined

  const service: InstalledScheduleService = {
    list: args => inner.list(args),
    async managedList() {
      await host?.refreshWork()
      return inner.list({}, true)
    },
    async managedRuns() {
      await host?.refreshWork()
      return (await inner.load()).runs ?? []
    },
    reconcile: result => {
      if (!inner.runs) throw new Error('schedule runs unavailable')
      return inner.runs.reconcile(result)
    },
    load: () => inner.load(),
    async create(...args) {
      const result = await inner.create(...args)
      host?.notifyMutation()
      return result
    },
    async update(...args) {
      const result = await inner.update(...args)
      host?.notifyMutation()
      return result
    },
    async delete(...args) {
      const result = await inner.delete(...args)
      host?.notifyMutation()
      return result
    },
    async enable(...args) {
      const result = await inner.enable(...args)
      host?.notifyMutation()
      return result
    },
    async disable(...args) {
      const result = await inner.disable(...args)
      host?.notifyMutation()
      return result
    },
    async trial(...args) {
      if (!inner.runs) throw new Error('schedule runs unavailable')
      const run = await inner.runs.trial(...args)
      void host?.scan()
      return { ok: true, action: 'trial', run }
    },
  }

  const stopTool = ports.tools.register(createFishScheduleTool(bindScheduleToolRunner(service)))

  function replyJson(response: ScheduleResponseLike, status: number, body: unknown, head: boolean): void {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    response.end(head ? undefined : JSON.stringify(body))
  }

  const stopRoute = ports.webServer.register({
    kind: 'exact',
    path: resources.routes.schedule,
    handler: (request, response) => {
      void handleScheduleRequest({ service: inner, method: request.method }).then((result) => {
        replyJson(response, result.status, result.body, request.method === 'HEAD')
      })
    },
  })

  if (dispatch || deliverer) {
    host = createScheduleHost({
      service: inner,
      now,
      dispatch,
      inspectWork,
      getTarget,
      deliver: deliverer?.deliver.bind(deliverer),
      getActiveSessionId: getActiveSessionId ?? (() => readActiveSessionId(resources.paths.proactive)),
      logger: log,
    })
  }
  if (ownsSchedule) scanningPaths.add(path)

  let recovery: Promise<ScheduleDoc> | undefined
  const boot = Promise.resolve(ready).then(async () => {
    if (closing) return
    if (host) return host.start()
    recovery = inner.runs?.recoverOffline()
    await recovery
  })
  void boot.catch((error) => warnSafely(log, '[chonkyfish/schedule] boot failed', error))

  return {
    service,
    host,
    close() {
      if (closing) return closing
      closing = Promise.allSettled([host?.close(), recovery]).finally(() => {
        if (ownsSchedule) scanningPaths.delete(path)
      })
      try {
        stopTool()
      } catch {
        /* ignore */
      }
      try {
        stopRoute()
      } catch {
        /* ignore */
      }
      return closing
    },
  }
}
