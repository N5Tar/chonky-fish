/**
 * schedule.json 原子读写 + 进程内写队列。不做 version 业务判断。
 */

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  emptyScheduleDoc,
  validateScheduleDoc,
  scheduleError,
  ERROR_CODES,
} from '../../../../core/modules/schedule/schema.ts'
import type { ScheduleDoc, ScheduleError, ScheduleRepository } from '../../../../core/modules/schedule/types.ts'

export interface ScheduleRepositoryOptions {
  path: string
  syncDirectory?: (dir: string) => Promise<void>
  withMigrationRead?: <T>(fn: () => Promise<T>) => Promise<T>
  withMigrationWrite?: <T>(fn: () => Promise<T>) => Promise<T>
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function createScheduleRepository({
  path,
  syncDirectory,
  withMigrationRead = (fn) => fn(),
  withMigrationWrite = (fn) => fn(),
}: ScheduleRepositoryOptions): ScheduleRepository & { isCorrupt(): boolean } {
  if (!path) throw new Error('schedule path required')
  let chain: Promise<unknown> = Promise.resolve()
  let corrupt: ScheduleError | null = null

  async function readRaw(): Promise<ScheduleDoc> {
    try {
      // 只有 ENOENT 可以创建空日程。截断、空白或编码损坏的原件不能被初始化覆盖。
      const text = utf8.decode(await readFile(path))
      return validateScheduleDoc(JSON.parse(text))
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code === 'ENOENT') return emptyScheduleDoc()
      if (code === ERROR_CODES.CORRUPT) {
        corrupt = error as ScheduleError
        throw error
      }
      if (error instanceof SyntaxError || code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
        corrupt = scheduleError(ERROR_CODES.CORRUPT, 'schedule.json is not valid JSON')
        throw corrupt
      }
      throw error
    }
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task)
    chain = run.catch(() => {})
    return run
  }

  return {
    isCorrupt(): boolean {
      return Boolean(corrupt)
    },
    load(): Promise<ScheduleDoc> {
      return withMigrationRead(() =>
        enqueue(async () => {
          if (corrupt) throw corrupt
          return structuredClone(await readRaw())
        }),
      )
    },
    update(mutator: (doc: ScheduleDoc) => ScheduleDoc | Promise<ScheduleDoc>): Promise<ScheduleDoc> {
      return withMigrationWrite(() =>
        enqueue(async () => {
          if (corrupt) throw corrupt
          const current = await readRaw()
          const next = await mutator(structuredClone(current))
          if (isDeepStrictEqual(current, next)) return current
          const validated = validateScheduleDoc(next)
          await mkdir(dirname(path), { recursive: true, mode: 0o700 })
          const temp = path + '.' + randomUUID() + '.tmp'
          let renamed = false
          try {
            const file = await open(temp, 'wx', 0o600)
            try {
              await file.writeFile(JSON.stringify(validated, null, 2) + '\n')
              await file.sync()
            } finally {
              await file.close()
            }
            await rename(temp, path)
            renamed = true
            if (typeof syncDirectory === 'function') await syncDirectory(dirname(path))
          } catch {
            throw scheduleError(ERROR_CODES.INTERNAL, renamed ? 'schedule sync failed' : 'schedule write failed')
          } finally {
            if (!renamed) await unlink(temp).catch(() => {})
          }
          return structuredClone(validated)
        }),
      )
    },
  }
}
