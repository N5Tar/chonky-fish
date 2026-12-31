/**
 * 桌面版首次设置（ROUTES.hello）：
 */
import type { Resources } from '../../shared/resources/index.ts'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { validateTimeScale } from '../../../core/modules/abs/clock.ts'
import { validRestTime } from '../../../core/modules/abs/rest.ts'
import { createHelloService } from '../../../core/modules/hello/service.ts'
import { createHelloHttpHandler, type HelloHttpServicePort } from '../../shared/adapters/hello/http.ts'
import { platform } from '../../shared/platform/index.ts'
import { initializeHelloInstallation } from '../../shared/storage/hello/installation.ts'
import { createHelloRepository } from '../../shared/storage/hello/repository.ts'
import { createMigrationRepository } from '../../shared/storage/migration/repository.ts'
import { createCollectionPreferences } from '../../shared/storage/perception/preferences.ts'
import type { PanelHandle } from './panel-state.ts'

export type HelloAbsConfig = ReturnType<Resources['getConfig']>['abs']
export type HelloResources = Pick<Resources,
  'paths' | 'routes' | 'limits' | 'spec' | 'isMigrationBusy' | 'withMigrationRead' | 'withMigrationWrite'
  | 'getConfig' | 'configRevision' | 'updateConfig'
>

export interface PerceptionServiceLike {
  getStatus(): {
    readonly capabilities?: { readonly supported?: boolean; readonly reason?: string | null }
    readonly collectionPreference?: { readonly requested?: boolean }
    readonly state: string
    readonly error?: { readonly code?: string | null } | null
  }
  getControlState(): { readonly revision: number }
  setRequested(requested: boolean, options: { expectedRevision: number; expectedRequested?: boolean }): unknown
}

export interface HelloContext {
  readonly resources: HelloResources
  readonly ready?: Promise<unknown>
  readonly absService?: { syncClock(): unknown } | null
  readonly social?: { capabilityState?(): { readonly dingtalk?: { readonly connected: boolean; readonly ownerBound: boolean } } & object } | null
  readonly perception?: {
    readonly ready?: Promise<unknown>
    getService?(): PerceptionServiceLike | null | undefined
  } | null
  readonly panel: PanelHandle
  readonly installationExisting?: boolean
  isActive?(id: string): boolean
  readonly logger?: { warn?(...args: unknown[]): void }
}

export interface HelloRuntime {
  readonly routes: {
    register(registration: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: IncomingMessage, response: ServerResponse): Promise<void>
    }): () => void
  }
}

interface HelloServiceLike extends HelloHttpServicePort {
  close?(): Promise<unknown> | unknown
  [key: string]: unknown
}

interface HelloModuleHandle {
  readonly ready: Promise<void>
  getFailure(): string | null
  getService(): HelloServiceLike | null
  close(): Promise<void>
}

const unavailable = (code: string): Error & { code: string; outcome: 'not_applied' } =>
  Object.assign(new Error(code), { code, outcome: 'not_applied' as const })

function asErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** 仅在可写宿主恢复迁移后、ensureLayout 和业务插件创建默认文件前调用。 */
export function detectDesktopInstallation({ resources }: { readonly resources: Pick<HelloResources, 'paths' | 'spec'> }): Promise<boolean> {
  return initializeHelloInstallation({ resources, syncDirectory: platform.syncDirectory })
}

export async function install(runtime: HelloRuntime, context: HelloContext): Promise<HelloModuleHandle> {
  const { resources, ready = Promise.resolve(), absService, social, perception, isActive = () => true, logger } = context
  const { routes, limits } = resources
  const warn = (...args: unknown[]): void => { try { logger?.warn?.(...args) } catch { /* best effort */ } }

  let closed = false
  let helloService: HelloServiceLike | null = null
  let helloFailure: string | null = null
  const controlEpoch = randomUUID()

  const hasPersona = (): boolean => isActive('companion.state') && isActive('companion.persona')
  const hasAbs = (): boolean => isActive('companion.abs') && isActive('desktop.config')
  function requireBasePlugins(): void {
    if (!hasPersona()) throw unavailable('HELLO_PERSONA_UNAVAILABLE')
    if (!hasAbs() || !absService) throw unavailable('ABS_UNAVAILABLE')
  }

  function readPanel() {
    if (!hasPersona()) return { generation: 0, state: {} }
    return context.panel.read()
  }

  function writePanelIdentity(identity: Parameters<PanelHandle['patchIdentity']>[0]) {
    requireBasePlugins()
    return context.panel.patchIdentity(identity)
  }

  async function inspectPerception() {
    const unsupported = {
      supported: false,
      requested: false,
      controlRevision: null as string | null,
      state: 'unsupported',
      reason: 'PERCEPTION_UNAVAILABLE' as string | null,
    }
    if (!isActive('companion.perception')) return unsupported
    await perception?.ready
    const service = perception?.getService?.()
    if (!service) {
      const requested: boolean = await createCollectionPreferences(resources.paths.perceptionPreferences, {
        syncDirectory: platform.syncDirectory,
        withMigrationRead: resources.withMigrationRead,
        withMigrationWrite: resources.withMigrationWrite,
      }).read()
      return { ...unsupported, requested }
    }
    const status = service.getStatus()
    const control = service.getControlState()
    return {
      controlRevision: `${controlEpoch}:${control.revision}`,
      supported: status.capabilities?.supported === true,
      requested: status.collectionPreference?.requested === true,
      state: status.state === 'stale' ? 'running' : status.state,
      observationState: status.state,
      reason: status.capabilities?.reason || status.error?.code || null,
    }
  }

  const readAbs = () => resources.withMigrationRead(() => {
    const active = hasAbs()
    const config = active ? resources.getConfig().abs : resources.spec.DEFAULT_CONFIG.abs
    return { revision: active ? resources.configRevision() : null, timeScale: config.timeScale, restHours: config.restHours, mode: config.mode }
  })

  async function inspectSocial() {
    if (!isActive('companion.social')) return { configured: false, dingtalk: { connected: false, ownerBound: false } }
    return resources.withMigrationRead(async () => {
      let configured = false
      try {
        const saved: unknown = JSON.parse(await readFile(resources.paths.socialConfig, 'utf8'))
        const connections = saved && typeof saved === 'object' && 'connections' in saved && Array.isArray(saved.connections)
          ? saved.connections
          : []
        configured = connections.length > 0
      } catch (error: unknown) {
        if (asErrorCode(error) !== 'ENOENT') throw error
      }
      const capabilities = social?.capabilityState?.() || { dingtalk: { connected: false, ownerBound: false } }
      return { ...capabilities, configured }
    })
  }

  const baseHandler = createHelloHttpHandler({
    getService: () => (closed ? null : helloService),
    getFailure: () => helloFailure,
    maxBodyBytes: limits.helloBodyBytes,
  })

  const disposeRoute = runtime.routes.register({
    kind: 'exact',
    path: routes.hello,
    handler: async (request, response) => {
      if (request.method === 'HEAD') {
        // 复用 GET 逻辑但只发响应头
        const headRes = {
          writeHead(status: number, headers?: Record<string, string>) { response.writeHead(status, headers) },
          end() { response.end() },
        }
        await baseHandler({ ...request, method: 'GET' }, headRes)
        return
      }
      await baseHandler(request, response)
    },
  })

  const initialized = (async () => {
    await ready
    if (closed) return
    const installationExisting = context.installationExisting ?? await detectDesktopInstallation({ resources })
    if (closed) return
    const store = createHelloRepository({
      path: resources.paths.hello,
      withMigrationRead: resources.withMigrationRead,
      withMigrationWrite: resources.withMigrationWrite,
      syncDirectory: platform.syncDirectory,
    })
    const service: HelloServiceLike = createHelloService({
      store,
      isMigrationBusy: resources.isMigrationBusy,
      installationExisting,
      readCommittedImport: () => resources.withMigrationRead(() => createMigrationRepository({ resources }).readCommittedImport()),
      panel: {
        read: readPanel,
        patchIdentity: writePanelIdentity,
      },
      abs: {
        readSettings: readAbs,
        updateSettings: async ({ expectedRevision, timeScale, restHours }: {
          readonly expectedRevision: string | null
          readonly timeScale: number
          readonly restHours?: { readonly enabled?: unknown; readonly start?: unknown; readonly end?: unknown }
        }) => {
          requireBasePlugins()
          if (typeof expectedRevision !== 'string') throw unavailable('STALE_TARGET')
          try {
            validateTimeScale(timeScale)
            if (typeof restHours?.enabled !== 'boolean' || !validRestTime(restHours.start) || !validRestTime(restHours.end) || restHours.start === restHours.end) {
              throw new Error('ABS_INVALID_REST_HOURS')
            }
          } catch {
            throw unavailable('HELLO_INVALID_ABS')
          }
          await resources.updateConfig({ abs: { timeScale, restHours } }, { expectedRevision })
          if (!absService) throw unavailable('ABS_UNAVAILABLE')
          await resources.withMigrationWrite(() => absService.syncClock())
          return readAbs()
        },
      },
      perception: {
        inspect: inspectPerception,
        setRequested: async (
          requested: boolean,
          { expectedControlRevision, expectedRequested }: { readonly expectedControlRevision?: string | null; readonly expectedRequested?: boolean } = {},
        ) => {
          if (resources.isMigrationBusy()) throw unavailable('MIGRATION_BUSY')
          if (!isActive('companion.perception')) throw unavailable('PERCEPTION_UNAVAILABLE')
          const before = await inspectPerception()
          await resources.withMigrationWrite(() => {
            const activeService = perception?.getService?.()
            if (!activeService && (requested || before.requested)) throw unavailable('PERCEPTION_UNAVAILABLE')
            if (!activeService) {
              if (expectedControlRevision !== null || expectedRequested !== before.requested) throw unavailable('STALE_TARGET')
              return
            }
            const control = activeService.getControlState()
            if (expectedControlRevision !== `${controlEpoch}:${control.revision}`) throw unavailable('STALE_TARGET')
            return activeService.setRequested(requested, { expectedRevision: control.revision, expectedRequested })
          })
          return inspectPerception()
        },
      },
      social: { inspect: inspectSocial },
    })
    // 一次提交必须依次更新身份和作息。在写入第一步前先核对两者，以免留下半次提交。
    helloService = {
      ...service,
      async applyBase(input: Record<string, unknown>) { requireBasePlugins(); return service.applyBase(input) },
      async resume(input: Record<string, unknown>) { requireBasePlugins(); return service.resume(input) },
    }
  })().catch((error: unknown) => {
    helloFailure = 'HELLO_STARTUP_FAILED'
    warn('[desktop/hello] startup failed', error)
  })

  await initialized

  return {
    ready: initialized,
    getFailure: () => helloFailure,
    getService: () => (closed ? null : helloService),
    async close() {
      closed = true
      try { disposeRoute() } catch { /* already gone */ }
      try { await initialized } catch { /* already logged */ }
      await helloService?.close?.()
      helloService = null
    },
  }
}
