import { createMigrationService, type MigrationResources } from '../../../../core/modules/migration/core.ts'
import * as archiveCodec from '../../storage/migration/archive.ts'
import { createMigrationRepository, type MigrationRepositoryResources } from '../../storage/migration/repository.ts'
import { registerMigrationRoutes, type MigrationAuthPort, type MigrationRoutesMap, type MigrationWebServerPort } from './http.ts'

export interface InstallMigrationPorts {
  readonly connection?: MigrationAuthPort
  readonly webServer?: MigrationWebServerPort
}

export interface InstallMigrationResources extends Omit<MigrationResources, 'paths'>, MigrationRepositoryResources {
  readonly routes: MigrationRoutesMap
}

export interface InstallMigrationOptions {
  readonly resources: InstallMigrationResources
  readonly ready?: Promise<unknown>
  readonly pluginVersion?: string
  readonly beforeExclusive?: () => Promise<unknown> | unknown
  readonly beforePublish?: () => Promise<unknown> | unknown
  readonly onExclusive?: (value: boolean) => void
  readonly onCommitted?: () => Promise<unknown> | unknown
}

export interface InstalledMigration {
  readonly service: ReturnType<typeof createMigrationService>
  close(): void
}

export function installMigration(
  ports: InstallMigrationPorts,
  {
    resources,
    ready = Promise.resolve(),
    pluginVersion = '0.0.0',
    beforeExclusive,
    beforePublish,
    onExclusive,
    onCommitted,
  }: InstallMigrationOptions,
): InstalledMigration {
  let closed = false
  const repository = createMigrationRepository({
    resources,
    beforeExclusive: beforeExclusive ? async () => { await beforeExclusive() } : undefined,
    beforePublish: beforePublish ? async () => { await beforePublish() } : undefined,
    onExclusive,
    onCommitted: onCommitted ? async () => { await onCommitted() } : undefined,
  })
  const service = createMigrationService({ resources, storage: repository, archiveCodec, pluginVersion })
  const httpService = {
    prepareExport: () => service.prepareExport(),
    download: (id: string | null) => service.download(id ?? ''),
    inspect: (archive: Buffer) => service.inspect(archive),
    commit: (id: string) => service.commit(id),
    cancel: (id: string) => service.cancel(id),
    status: (id: string | null) => service.status(id ?? undefined),
  }
  const dispose = ports.webServer && ports.connection
    ? registerMigrationRoutes(
        { connection: ports.connection, webServer: ports.webServer },
        { service: httpService, resources, ready, isClosed: () => closed },
      )
    : ports.webServer
      ? (() => { throw new Error('Connection request authentication is required for migration routes') })()
      : () => {}
  return {
    service,
    close() {
      if (closed) return
      closed = true
      dispose()
    },
  }
}
