import { randomUUID } from 'node:crypto'
import { link, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

type MigrationRunner = <T>(operation: () => T | Promise<T>) => Promise<T>

export interface CollectionPreferencesOptions {
  syncDirectory?: (dir: string) => Promise<void>
  withMigrationWrite?: MigrationRunner
  withMigrationRead?: MigrationRunner
}

export interface CollectionPreferencesStore {
  read(): Promise<boolean>
  write(value: boolean): Promise<boolean>
  createIfAbsent(value: boolean): Promise<boolean>
}

interface CodedError extends Error {
  code: string
}

const MAX_BYTES = 4096
const fault = (code: string, message: string): CodedError => Object.assign(new Error(message), { code })

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

const passThrough: MigrationRunner = (operation) => Promise.resolve(operation())

/** Only explicit local collection intent; never samples, activity or OS permissions. */
export function createCollectionPreferences(
  file: string,
  {
    syncDirectory,
    withMigrationWrite = passThrough,
    withMigrationRead = passThrough,
  }: CollectionPreferencesOptions = {},
): CollectionPreferencesStore {
  if (typeof syncDirectory !== 'function') throw new TypeError('createCollectionPreferences requires syncDirectory')
  const flushDirectory = syncDirectory
  const target = resolve(file)
  const directory = dirname(target)
  let tail: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn)
    tail = next.catch(() => {})
    return next
  }

  function save(value: boolean, exclusive: boolean): Promise<boolean> {
    return serial(async () => {
      if (typeof value !== 'boolean') throw fault('PREFERENCE_INVALID', '采集偏好必须是布尔值')
      const temporary = `${target}.${randomUUID()}.tmp`
      let handle: FileHandle | undefined
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        handle = await open(temporary, 'wx', 0o600)
        await handle.writeFile(JSON.stringify({ version: 1, collectionEnabled: value }) + '\n', 'utf8')
        await handle.sync()
        await handle.close()
        handle = undefined
        if (exclusive) {
          try {
            await link(temporary, target)
          } catch (error) {
            if (errorCode(error) === 'EEXIST') return false
            throw error
          }
        } else {
          await rename(temporary, target)
        }
        await flushDirectory(directory)
        return exclusive ? true : value
      } catch {
        throw fault('PREFERENCE_WRITE_FAILED', '未能保存采集偏好；请修复存储后重试')
      } finally {
        await handle?.close()
        // Delete only this exact absolute, same-directory temporary path.
        if (resolve(temporary) === temporary && dirname(temporary) === directory && temporary.startsWith(`${target}.`)) {
          try {
            await unlink(temporary)
          } catch (error) {
            if (errorCode(error) !== 'ENOENT') {
              throw fault('PREFERENCE_WRITE_FAILED', '采集偏好临时文件清理失败')
            }
          }
        }
      }
    })
  }

  return {
    read: () => withMigrationRead(() => serial(async () => {
      let handle: FileHandle | undefined
      try {
        handle = await open(target, 'r')
        if ((await handle.stat()).size > MAX_BYTES) {
          throw fault('PREFERENCE_INVALID', '采集偏好文件损坏，未自动开始采集')
        }
        const data = Buffer.alloc(MAX_BYTES + 1)
        let bytesRead = 0
        while (bytesRead < data.length) {
          const result = await handle.read(data, bytesRead, data.length - bytesRead, bytesRead)
          if (!result.bytesRead) break
          bytesRead += result.bytesRead
        }
        if (bytesRead > MAX_BYTES) {
          throw fault('PREFERENCE_INVALID', '采集偏好文件损坏，未自动开始采集')
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(data.subarray(0, bytesRead).toString('utf8'))
        } catch {
          throw fault('PREFERENCE_INVALID', '采集偏好文件损坏，未自动开始采集')
        }
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          Object.keys(parsed).length !== 2 ||
          !('version' in parsed) ||
          parsed.version !== 1 ||
          !('collectionEnabled' in parsed) ||
          typeof parsed.collectionEnabled !== 'boolean'
        ) {
          throw fault('PREFERENCE_INVALID', '采集偏好文件损坏，未自动开始采集')
        }
        return parsed.collectionEnabled
      } catch (error) {
        const code = errorCode(error)
        if (code === 'ENOENT') return false
        if (code === 'PREFERENCE_INVALID') throw error
        throw fault('PREFERENCE_READ_FAILED', '无法读取采集偏好，未自动开始采集')
      } finally {
        await handle?.close()
      }
    })),
    write: (value) => withMigrationWrite(() => save(value, false)),
    // Explicit migration only: atomically create if absent, never replace a user choice.
    createIfAbsent: (value) => withMigrationWrite(() => save(value, true)),
  }
}
