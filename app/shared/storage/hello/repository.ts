import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { clone, fail, validateState, type HelloState } from '../../../../core/modules/hello/schema.ts'
import type { HelloStorePort } from '../../../../core/modules/hello/service.ts'

type MigrationRunner = <T>(fn: () => T | Promise<T>) => Promise<T>

export interface HelloRepositoryOptions {
  path?: string
  withMigrationRead?: MigrationRunner
  withMigrationWrite?: MigrationRunner
  syncDirectory?: (dir: string) => Promise<void>
}

export interface HelloRepository extends HelloStorePort {
  write(state: HelloState, expectedRevision: number | null): Promise<HelloState>
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

const passThrough: MigrationRunner = (fn) => Promise.resolve(fn())

export function createHelloRepository({
  path,
  withMigrationRead = passThrough,
  withMigrationWrite = passThrough,
  syncDirectory,
}: HelloRepositoryOptions = {}): HelloRepository {
  if (!path) throw new Error('Hello state path required')
  const statePath = path
  const stateDir = dirname(statePath)
  let chain: Promise<unknown> = Promise.resolve()

  async function readRaw(): Promise<HelloState | null> {
    try {
      return validateState(JSON.parse(await readFile(statePath, 'utf8')))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw fail('HELLO_CORRUPT_STATE', 'unknown')
    }
  }

  return {
    read: () => withMigrationRead(async () => {
      await chain
      const raw = await readRaw()
      return raw === null ? null : clone(raw)
    }),
    write(state: HelloState, expectedRevision: number | null): Promise<HelloState> {
      const task = chain.then(() => withMigrationWrite(async () => {
        validateState(state)
        const current = await readRaw()
        if ((current?.revision ?? null) !== expectedRevision) throw fail('HELLO_STALE_REVISION')
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        const temp = `${statePath}.${randomUUID()}.tmp`
        let renamed = false
        try {
          const file = await open(temp, 'wx', 0o600)
          try {
            await file.writeFile(JSON.stringify(state, null, 2) + '\n')
            await file.sync()
          } finally {
            await file.close()
          }
          await rename(temp, statePath)
          renamed = true
          if (syncDirectory) await syncDirectory(stateDir)
          else {
            let dir: FileHandle | undefined
            try {
              dir = await open(stateDir, 'r')
              await dir.sync()
            } finally {
              await dir?.close()
            }
          }
        } catch {
          throw fail('HELLO_WRITE_FAILED', renamed ? 'unknown' : 'not_applied')
        } finally {
          if (!renamed) await unlink(temp).catch(() => {})
        }
        return clone(state)
      }))
      chain = task.catch(() => {})
      return task
    },
  }
}
