import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  createProactiveService as createService,
  type ProactiveServiceOptions,
} from '../../../core/modules/proactive/proactive.ts'
import {
  createProactiveStore as createStore,
  type ProactiveStore,
  type ProactiveStoreData,
} from '../../../core/modules/proactive/store.ts'

export interface LocalProactiveStoreOptions {
  file: string
  now?: () => number
}

export interface LocalProactiveStore extends ProactiveStore {
  readonly file: string
}

export interface LocalProactiveServiceOptions extends Omit<ProactiveServiceOptions, 'store'> {
  resources: ProactiveServiceOptions['resources'] & {
    readonly paths: { readonly proactive: string } & Record<string, unknown>
  }
}

export function createProactiveStore({ file, now }: LocalProactiveStoreOptions): LocalProactiveStore {
  const storage = {
    read: (): unknown => JSON.parse(readFileSync(file, 'utf8')),
    write(data: ProactiveStoreData): void {
      mkdirSync(dirname(file), { recursive: true })
      const temporary = `${file}.${process.pid}.tmp`
      try {
        writeFileSync(temporary, JSON.stringify(data, null, 2), 'utf8')
        renameSync(temporary, file)
      } catch (error) {
        try { unlinkSync(temporary) } catch {}
        throw error
      }
    },
  }
  return { file, ...createStore({ storage, now }) }
}

export function createProactiveService(options: LocalProactiveServiceOptions) {
  const store = createProactiveStore({ file: options.resources.paths.proactive, now: options.now })
  return createService({ ...options, store })
}
