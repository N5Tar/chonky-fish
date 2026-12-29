/**
 * installSchedule：工具 + HTTP + 装甲。
 */

import { createScheduleRepository } from '../../storage/schedule/repository.js'
import { platform } from '../../platform/index.js'
import {
  createScheduleService,
  createFishScheduleTool,
  bindScheduleToolRunner,
} from '../../../../core/modules/schedule/index.js'
import { createScheduleHost, readActiveSessionId } from './host.js'
import { handleScheduleRequest } from './http.js'

// 桌面端已有产品根进程锁。这里防止同一进程在旧宿主排空前再次装配该文件。
const scanningPaths = new Set()

/**
 * @param {any} ports
 * @param {{
 *   resources: any,
 *   deliverer?: { deliver: Function } | null,
 *   dispatch?: Function,
 *   getTarget?: Function,
 *   now?: () => number,
 *   getActiveSessionId?: () => string | null,
 *   ready: Promise<unknown>,
 *   logger?: any,
 * }} options
 */
export function installSchedule(ports, { resources, deliverer, dispatch, getTarget, inspectWork, getActiveSessionId, now, ready, logger } = {}) {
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
    warn: (...args) => {
      try {
        log?.warn?.(...args)
      } catch {
        /* ignore */
      }
    },
  })
  /** @type {ReturnType<typeof createScheduleHost> | null} */
  let host = null
  let closing

  const service = {
    list: args => inner.list(args),
    async managedList() {
      await host?.refreshWork()
      return inner.list({}, true)
    },
    async managedRuns() {
      await host?.refreshWork()
      return (await inner.load()).runs ?? []
    },
    reconcile: result => inner.runs.reconcile(result),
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
      const run = await inner.runs.trial(...args)
      void host.scan()
      return { ok: true, action: 'trial', run }
    },
  }

  const stopTool = ports.tools.register(createFishScheduleTool(bindScheduleToolRunner(service)))

  function replyJson(response, status, body, head) {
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
      logger: logger || ports.logger,
    })
  }
  if (ownsSchedule) scanningPaths.add(path)

  let recovery
  const boot = Promise.resolve(ready).then(async () => {
    if (closing) return
    if (host) return host.start()
    recovery = inner.runs?.recoverOffline()
    await recovery
  })
  void boot.catch((error) => {
    try {
      ;(logger || ports.logger)?.warn?.('[chonkyfish/schedule] boot failed', error)
    } catch {
      /* ignore */
    }
  })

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
