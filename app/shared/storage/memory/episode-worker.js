import { parentPort, workerData } from 'node:worker_threads'
import { createEpisodeStore } from './episodes.js'

// Private path checks and SQLite are synchronous. Keep them off the chat event loop.
const { home, work, ownerId, method, args, cancelled } = workerData
try {
  const store = createEpisodeStore({ paths: { home }, work }, ownerId, () => !cancelled || !Atomics.load(cancelled, 0))
  const result = store[method](...args)
  parentPort.postMessage({ result })
} catch (error) {
  parentPort.postMessage({ error: error?.code || 'EPISODE_STORE' })
}
