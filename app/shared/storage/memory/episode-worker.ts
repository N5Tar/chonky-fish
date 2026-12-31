import { parentPort, workerData } from 'node:worker_threads'
import { createEpisodeStore } from './episodes.ts'
import type { EpisodeStore, EpisodeStoreChange } from './episodes.ts'
import type { EpisodeInput } from '../../../../core/modules/memory/types.ts'

type EpisodeWorkerRequest =
  | { readonly home: string; readonly work: boolean; readonly ownerId: string; readonly cancelled?: Int32Array; readonly method: 'snapshot' | 'clear'; readonly args: readonly [] }
  | { readonly home: string; readonly work: boolean; readonly ownerId: string; readonly cancelled?: Int32Array; readonly method: 'audit'; readonly args: readonly [string, number?] }
  | { readonly home: string; readonly work: boolean; readonly ownerId: string; readonly cancelled?: Int32Array; readonly method: 'form'; readonly args: readonly [string, string | null, readonly EpisodeInput[], (string | null)?] }
  | { readonly home: string; readonly work: boolean; readonly ownerId: string; readonly cancelled?: Int32Array; readonly method: 'change'; readonly args: readonly [string, string, number, EpisodeStoreChange] }

function invoke(store: EpisodeStore, request: EpisodeWorkerRequest): unknown {
  switch (request.method) {
    case 'snapshot': return store.snapshot()
    case 'clear': return store.clear()
    case 'audit': return store.audit(...request.args)
    case 'form': return store.form(...request.args)
    case 'change': return store.change(...request.args)
    default: throw Object.assign(new Error('EPISODE_STORE'), { code: 'EPISODE_STORE' })
  }
}

// Private path checks and SQLite are synchronous. Keep them off the chat event loop.
const request = workerData as EpisodeWorkerRequest
try {
  const { home, work, ownerId, cancelled } = request
  const store = createEpisodeStore({ paths: { home }, work }, ownerId, () => !cancelled || !Atomics.load(cancelled, 0))
  const result = invoke(store, request)
  parentPort?.postMessage({ result })
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
  parentPort?.postMessage({ error: code || 'EPISODE_STORE' })
}
