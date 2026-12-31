import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { FILES } from '../../../../core/contracts/spec.ts'
import {
  createPerceptionService,
  type PerceptionCapabilities,
  type PerceptionService,
  type PerceptionServiceOptions,
} from '../../../../core/modules/perception/service.ts'
import type { PerceptionConfigOverrides } from '../../../../core/modules/perception/config.ts'
import { readErrorCode, readErrorMessage } from '../../http/json-body.ts'
import { platform } from '../../platform/index.ts'
import { createCollector } from '../../platform/perception/collector.ts'
import type { PerceptionCollectorInfo } from '../../resources/index.ts'
import { createCollectionPreferences } from '../../storage/perception/preferences.ts'
import {
  createPerceptionStore,
  type CreatePerceptionStoreOptions,
  type PerceptionDatabaseConstructor,
  type PerceptionStore,
} from '../../storage/perception/sqlite.ts'
import { registerPerceptionRoute, type PerceptionRoutePorts } from './http.ts'
import { createPerceptionTool, type PerceptionTool } from './tools.ts'

export interface PerceptionFailure {
  readonly code: 'PERCEPTION_UNAVAILABLE'
  readonly message: string
}

export interface PerceptionPorts {
  readonly logger?: { warn?(...args: unknown[]): void }
  readonly tools?: {
    register(tool: PerceptionTool, options: { when: (context?: { readonly agent?: unknown }) => boolean }): () => void
  }
  readonly webServer?: PerceptionRoutePorts['webServer']
}

export interface PerceptionResourcesPort {
  readonly paths: {
    readonly workspace: string
    readonly perception: string
    readonly perceptionDatabase: string
    readonly perceptionPreferences?: string
  }
  readonly routes: { readonly perception: string }
  getConfig(): { readonly perception: PerceptionConfigOverrides & { readonly enabled: boolean } }
  perceptionCollector(): PerceptionCollectorInfo
  isMigrationBusy?(): boolean
  withMigrationWrite?<T>(operation: () => T | Promise<T>): Promise<T>
  withMigrationRead?<T>(operation: () => T | Promise<T>): Promise<T>
}

export interface InstallPerceptionOptions {
  readonly resources: PerceptionResourcesPort
  readonly ready?: Promise<unknown>
  readonly loadSqlite?: () => Promise<{ readonly DatabaseSync: PerceptionDatabaseConstructor }>
  readonly serviceFactory?: (options: PerceptionServiceOptions) => PerceptionService
  readonly storeFactory?: (options: CreatePerceptionStoreOptions) => PerceptionStore
}

export interface InstalledPerception {
  readonly ready: Promise<void>
  close(): Promise<void>
  getService(): PerceptionService | null
  getFailure(): PerceptionFailure | null
}

// In-process hot reload ownership only; no standalone lock manager or service.
const owners = new Map<string, { close(): Promise<void> }>()

/** The plugin owns this instance; native collection is always opt-in. */
export function installPerception(
  ports: PerceptionPorts,
  {
    resources,
    ready: layoutReady = Promise.resolve(),
    loadSqlite = () => import('node:sqlite'),
    serviceFactory = createPerceptionService,
    storeFactory = createPerceptionStore,
  }: InstallPerceptionOptions,
): InstalledPerception {
  let closed = false
  let service: PerceptionService | null = null
  let serviceClosed = false
  let failure: PerceptionFailure | null = null
  let disposeRoute: () => void = () => {}
  let disposeTool: () => void = () => {}
  let closing: Promise<void> | null = null

  const warn = (error: unknown): void => {
    try {
      ports.logger?.warn?.('[chonkyfish] 感知模块不可用', readErrorCode(error) || readErrorMessage(error))
    } catch {
      /* ignore logger failures */
    }
  }
  const closeServiceOnce = async (target: PerceptionService): Promise<void> => {
    if (serviceClosed) return
    serviceClosed = true
    await target.close()
  }

  const ownerKey = resources.paths.perceptionDatabase
  const previousClosed = owners.get(ownerKey)?.close()
  const ready = (async (): Promise<void> => {
    let store: PerceptionStore | undefined
    try {
      await previousClosed
      await layoutReady
      if (closed) return
      const config = resources.getConfig().perception
      const sqlite = await loadSqlite()
      if (closed) return
      await mkdir(resources.paths.perception, { recursive: true, mode: 0o700 })
      const target = resources.perceptionCollector()
      const binaryPath = typeof target.binaryPath === 'string' && target.binaryPath.length > 0 ? target.binaryPath : null
      let capabilities: PerceptionCapabilities = {
        supported: target.supported && binaryPath !== null,
        reason: target.reason ?? (target.supported && binaryPath === null ? '采集器缺失或不可执行，请重新构建/安装支持此架构的插件' : undefined),
      }
      if (capabilities.supported && binaryPath !== null) {
        try {
          await access(binaryPath, constants.X_OK)
        } catch {
          capabilities = { supported: false, reason: '采集器缺失或不可执行，请重新构建/安装支持此架构的插件' }
        }
      }
      if (closed) return
      store = storeFactory({ dbPath: resources.paths.perceptionDatabase, DatabaseSync: sqlite.DatabaseSync, config })
      const preferencesPath = resources.paths.perceptionPreferences ?? join(resources.paths.perception, FILES.perceptionPreferences)
      const created = serviceFactory({
        store,
        binaryPath: binaryPath ?? undefined,
        capabilities,
        config,
        collectorFactory: createCollector,
        preferences: createCollectionPreferences(preferencesPath, {
          syncDirectory: platform.syncDirectory,
          withMigrationWrite: resources.withMigrationWrite || ((operation) => Promise.resolve(operation())),
          withMigrationRead: resources.withMigrationRead || ((operation) => Promise.resolve(operation())),
        }),
        isEnabled: () => !closed && !resources.isMigrationBusy?.() && resources.getConfig().perception.enabled,
      })
      service = created
      await created.initialize()
      if (closed) {
        service = null
        await closeServiceOnce(created)
      }
    } catch (cause) {
      failure = { code: 'PERCEPTION_UNAVAILABLE', message: readErrorMessage(cause) || '感知模块初始化失败' }
      try {
        if (service) await closeServiceOnce(service)
        else store?.close()
      } catch {
        /* ignore cleanup failures */
      }
      service = null
      warn(cause)
    }
  })()

  const close = (): Promise<void> => {
    if (closing) return closing
    closed = true
    try {
      disposeRoute()
    } catch {
      /* ignore */
    }
    try {
      disposeTool()
    } catch {
      /* ignore */
    }
    closing = (async () => {
      await ready
      if (service) await closeServiceOnce(service)
    })()
      .catch(warn)
      .finally(() => {
        if (owners.get(ownerKey)?.close === close) owners.delete(ownerKey)
      })
    return closing
  }

  try {
    if (ports.tools) {
      const { tool, when } = createPerceptionTool({
        resources,
        getService: () => service,
        getFailure: () => failure,
        isClosed: () => closed,
      })
      disposeTool = ports.tools.register(tool, { when })
    }
    if (ports.webServer) {
      disposeRoute = registerPerceptionRoute({ webServer: ports.webServer }, {
        resources,
        ready,
        getService: () => service,
        isClosed: () => closed,
        getFailure: () => failure,
      })
    }
  } catch (cause) {
    void close()
    throw cause
  }

  const handle: InstalledPerception = {
    ready,
    close,
    getService: () => service,
    getFailure: () => failure,
  }
  owners.set(ownerKey, handle)
  return handle
}
