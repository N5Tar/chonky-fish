import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import type { EpisodeError, EpisodeInput } from '../../../../core/modules/memory/types.ts'
import type { EpisodeAuditEntry, EpisodeStoreChange, EpisodeStoreResult } from './episodes.ts'

export interface EpisodeClientPaths {
  readonly home: string
  readonly personalProfile?: string
}

export interface EpisodeClient {
  readonly ownerId: string
  snapshot(): Promise<EpisodeStoreResult<void>>
  audit(id: string, revision?: number): Promise<EpisodeAuditEntry[]>
  form(
    generation: string,
    through: string | null,
    inputs: readonly EpisodeInput[],
    cursor?: string | null,
    signal?: AbortSignal,
  ): Promise<EpisodeStoreResult<string[]>>
  change(
    generation: string,
    id: string,
    revision: number,
    change: EpisodeStoreChange,
    signal?: AbortSignal,
  ): Promise<EpisodeStoreResult<void>>
  clear(): Promise<EpisodeStoreResult<void>>
}

type EpisodeWorkerMethod = 'snapshot' | 'audit' | 'form' | 'change' | 'clear'

interface EpisodeWorkerMessage<T> {
  readonly result?: T
  readonly error?: string
}

export function profileIdentity(paths: { readonly personalProfile: string }): string {
  const stat = lstatSync(paths.personalProfile, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('EPISODE_PROFILE')
  return createHash('sha256').update([stat.dev, stat.ino, stat.birthtimeNs].join('/')).digest('hex').slice(0, 32)
}

export function episodeClient(
  paths: EpisodeClientPaths,
  ownerId: string,
  { work = false }: { readonly work?: boolean } = {},
): EpisodeClient {
  const run = <T>(method: EpisodeWorkerMethod, args: readonly unknown[], signal?: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    if (!work && (typeof paths.personalProfile !== 'string' || ownerId !== profileIdentity({ personalProfile: paths.personalProfile }))) {
      throw new Error('EPISODE_PROFILE_CHANGED')
    }
    // The worker can be inside a synchronous ACL or SQLite wait when the turn ends.
    const cancelled = signal ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) : undefined
    const abort = () => { if (cancelled) Atomics.store(cancelled, 0, 1) }
    const worker = new Worker(new URL('./episode-worker.ts', import.meta.url), {
      workerData: { home: paths.home, work, ownerId, method, args, cancelled }, execArgv: [],
    })
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('message', (message: EpisodeWorkerMessage<T>) => {
      if (message.error) {
        const failure: EpisodeError = Object.assign(new Error(message.error), { code: message.error })
        reject(failure)
      } else if (message.result !== undefined) {
        resolve(message.result)
      } else {
        reject(new Error('EPISODE_WORKER_CLOSED'))
      }
    })
    worker.once('error', reject)
    worker.once('exit', () => {
      signal?.removeEventListener('abort', abort)
      reject(new Error('EPISODE_WORKER_CLOSED'))
    })
  })
  return {
    ownerId,
    snapshot: () => run('snapshot', []),
    audit: (id, revision) => run('audit', [id, revision]),
    form: (generation, through, inputs, cursor, signal) => run('form', [generation, through, inputs, cursor], signal),
    change: (generation, id, revision, change, signal) => run('change', [generation, id, revision, change], signal),
    clear: () => run('clear', []),
  }
}
