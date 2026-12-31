import { createSkillService, SKILL_LIMITS } from '../../../../core/modules/skills/core.ts'
import { createSkillTools } from '../../../../core/modules/skills/tools.ts'
import { createSkillFileStorage } from '../../storage/skills-file.ts'
import { registerSkillsRoute, type SkillsRoutePorts } from './http.ts'

export interface SkillsPorts {
  readonly tools: {
    register(tool: ReturnType<typeof createSkillTools>[number], options: { when: () => boolean }): () => void
  }
  readonly webServer?: SkillsRoutePorts['webServer']
}

export interface SkillsResourcesPort {
  readonly paths: { readonly skills: string }
  readonly routes: { readonly skills: string }
  getConfig(): { readonly skills: { readonly enabled: boolean } }
  isMigrationBusy?(): boolean
  withMigrationWrite?<T>(operation: () => T | Promise<T>): Promise<T>
  withMigrationRead?<T>(operation: () => T | Promise<T>): Promise<T>
}

export interface InstallSkillsOptions {
  readonly resources: SkillsResourcesPort
  readonly isVisible?: (id: string) => boolean
  readonly ready?: Promise<unknown>
}

export interface InstalledSkills {
  readonly service: ReturnType<typeof createSkillService>
  close(): void
}

/** Knowledge library with lifecycle checks, without caller permission gates. */
export function installSkills(
  ports: SkillsPorts,
  { resources, isVisible, ready = Promise.resolve() }: InstallSkillsOptions,
): InstalledSkills {
  let closed = false
  const storage = createSkillFileStorage({
    directory: resources.paths.skills,
    maxFileBytes: SKILL_LIMITS.maxFileBytes,
    isMigrationBusy: () => Boolean(resources.isMigrationBusy?.()),
    withMigrationWrite: resources.withMigrationWrite || ((operation) => Promise.resolve(operation())),
    withMigrationRead: resources.withMigrationRead || ((operation) => Promise.resolve(operation())),
  })
  const service = createSkillService({ isVisible, storage })
  const isAvailable = (): boolean => !closed && !resources.isMigrationBusy?.() && resources.getConfig().skills.enabled
  const tools = createSkillTools(service, { isAvailable, ready })
  const disposers: Array<() => void> = []
  const close = (): void => {
    if (closed) return
    closed = true
    for (const dispose of disposers.reverse()) dispose()
  }
  try {
    for (const tool of tools) disposers.push(ports.tools.register(tool, { when: isAvailable }))
    if (ports.webServer) disposers.push(registerSkillsRoute({ webServer: ports.webServer }, { service, resources, ready, isClosed: () => closed }))
  } catch (error) {
    close()
    throw error
  }
  return { service, close }
}
