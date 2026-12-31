import { mkdir, open, readFile, rename, unlink, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { FILES } from '../../../../core/contracts/spec.ts'
import { createAbsStore as createStore, type AbsStore } from '../../../../core/modules/abs/store.ts'

export interface CreateAbsStoreOptions {
  directory: string
  syncDirectory: (dir: string) => Promise<void>
}

const writers = new Set<string>()

export async function createAbsStore({ directory, syncDirectory }: CreateAbsStoreOptions): Promise<AbsStore> {
  if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('ABS directory required')
  if (typeof syncDirectory !== 'function') throw new TypeError('ABS store requires syncDirectory')
  const root = resolve(directory)
  await mkdir(root, { recursive: true })
  const snapshotPath = join(root, FILES.absSnapshot)
  const auditPath = join(root, FILES.absAudit)
  if (writers.has(root)) throw new Error('ABS store already has a writer in this process')
  writers.add(root)
  // All rename/unlink targets below are explicit children of this verified root.
  async function atomic(path: string, text: string): Promise<void> {
    if (path !== snapshotPath && path !== auditPath) throw new Error('Unexpected ABS write target')
    const temporary = `${path}.tmp`
    let handle: FileHandle | undefined = await open(temporary, 'w', 0o600)
    let renamed = false
    try {
      await handle.writeFile(text)
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temporary, path)
      renamed = true
    } catch (error) {
      await handle?.close().catch(() => {})
      if (!renamed) await unlink(temporary).catch(() => {})
      throw error
    }
    // Directory flush is a platform capability (app/shared/platform/): POSIX fsyncs the directory,
    // Windows cannot and keeps the synced file + atomic rename instead.
    await syncDirectory(root)
  }
  async function release(): Promise<void> {
    writers.delete(root)
  }
  return createStore({
    readSnapshot: () => readFile(snapshotPath, 'utf8'),
    readAudit: () => readFile(auditPath, 'utf8'),
    writeSnapshot: (text) => atomic(snapshotPath, text),
    writeAudit: (text) => atomic(auditPath, text),
    release,
  })
}
