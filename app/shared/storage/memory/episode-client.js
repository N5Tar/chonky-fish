import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

export function profileIdentity(paths) {
  const stat = lstatSync(paths.personalProfile, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('EPISODE_PROFILE')
  return createHash('sha256').update([stat.dev, stat.ino, stat.birthtimeNs].join('/')).digest('hex').slice(0, 32)
}

export function episodeClient(paths, ownerId, { work = false } = {}) {
  const run = (method, args, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    if (!work && ownerId !== profileIdentity(paths)) throw new Error('EPISODE_PROFILE_CHANGED')
    // The worker can be inside a synchronous ACL or SQLite wait when the turn ends.
    const cancelled = signal && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    const abort = () => Atomics.store(cancelled, 0, 1)
    const worker = new Worker(new URL('./episode-worker.js', import.meta.url), {
      workerData: { home: paths.home, work, ownerId, method, args, cancelled }, execArgv: [],
    })
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('message', ({ result, error }) => {
      if (error) reject(Object.assign(new Error(error), { code: error }))
      else resolve(result)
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
