import { DESKTOP } from '../../../core/contracts/spec.ts'
import { browserTasks, type BrowserTaskCommand } from './algorithms/browser-tasks.ts'

export interface BrowserPoolStats {
  busy: number
  peak: number
  branches: number
  tabPool?: unknown
}

export interface BrowserLane {
  readonly parallel: boolean
  bind(tabId: string | null | undefined): void
  map<T, R>(items: readonly T[], execute: (item: T, index: number, child: BrowserLane) => Promise<R>): Promise<R[]>
}

export interface BrowserPool {
  drain(): void
  schedule<R>(
    key: string | symbol,
    signal: AbortSignal,
    execute: (lane: BrowserLane) => Promise<R>,
    stats?: BrowserPoolStats,
  ): Promise<R>
}

export interface BrowserTaskResult {
  id?: string
  tabId?: string | null
  dependsOn?: string[]
  startMs?: number
  endMs?: number
  status?: string
  error?: string
  control?: { owner?: string }
  quickDecision?: { status?: string; reason?: string; steps?: number; inferenceMs?: number; elapsedMs?: number; batches?: number; inference?: unknown[] }
  tabPool?: unknown
  concurrency?: { peak: number; branches: number; elapsedMs: number }
}

export interface ParallelBrowserTasksResult {
  results: BrowserTaskResult[]
  elapsedMs: number
  untrustedWebContent: true
}

type QueueEntry =
  | { readonly kind: 'resume'; readonly resume: () => void }
  | { readonly kind: 'job'; readonly key: string | symbol; readonly start: () => void }

export const parallelInstructions = ' For independent starting pages use one parallel call with tasks:[{id,operation:"open",url,...}]. Idle work tabs are reused. Use each returned tabId for follow-ups. Snapshot restores archived pages by URL with fresh references. For pages needing persistent state or explicitly requested for retention use keepTab:true. Keep dependent actions on the same tab in order. Optional dependsOn contains predecessor IDs. Match results by id. If a tab needs human control, leave it alone and continue the other tasks. Never replay completed tasks. The app stacks previews automatically.'

// Shared by all turns in this workbench. A tab is serialized even when the
// commands came from different transports. Unrelated tabs can pass a busy one.
export function browserPool(limit: () => number = () => DESKTOP.work.browserParallelism): BrowserPool {
  const queue: QueueEntry[] = []
  const owners = new Map<string | symbol, object>()
  let active = 0

  // A waiting parent keeps its tab but yields its execution slot. This also
  // works when every outer task forks and when the user sets the limit to 1.
  function drain(): void {
    while (active < limit()) {
      const index = queue.findIndex(entry => entry.kind === 'resume' || !owners.has(entry.key))
      if (index < 0) return
      const [entry] = queue.splice(index, 1)
      active++
      if (entry.kind === 'resume') entry.resume()
      else entry.start()
    }
  }

  function schedule<R>(
    key: string | symbol,
    signal: AbortSignal,
    execute: (lane: BrowserLane) => Promise<R>,
    stats: BrowserPoolStats = { busy: 0, peak: 0, branches: 0 },
  ): Promise<R> {
    if (signal.aborted) return Promise.reject(signal.reason)
    const token = {}
    const { promise, resolve, reject } = Promise.withResolvers<R>()

    async function run(): Promise<void> {
      const enter = (): void => {
        stats.busy++
        if (stats.busy > stats.peak) stats.peak = stats.busy
      }
      enter()
      const lane: BrowserLane = {
        get parallel() { return limit() > 1 },
        bind(tabId) {
          if (!tabId) return
          const owner = owners.get(tabId)
          if (owner && owner !== token) throw Error('Browser tab already in use')
          owners.set(tabId, token)
        },
        async map<T, U>(items: readonly T[], fn: (item: T, index: number, child: BrowserLane) => Promise<U>): Promise<U[]> {
          signal.throwIfAborted()
          stats.branches += items.length
          stats.busy--
          active--
          try {
            const children = items.map((item, i) => schedule(Symbol(), signal, child => fn(item, i, child), stats))
            const results = await Promise.allSettled(children)
            const error = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
            if (error) throw error.reason
            return results.map(r => (r as PromiseFulfilledResult<U>).value)
          } finally {
            // Resume even after cancellation so cleanup and accounting run once.
            await new Promise<void>(resume => { queue.unshift({ kind: 'resume', resume }); drain() })
            enter()
          }
        },
      }
      try {
        signal.throwIfAborted()
        resolve(await execute(lane))
      } catch (e) {
        reject(e)
      } finally {
        for (const [ownedKey, owner] of owners) if (owner === token) owners.delete(ownedKey)
        stats.busy--
        active--
        drain()
      }
    }

    const cancel = (): void => {
      const i = queue.indexOf(entry)
      if (i >= 0) queue.splice(i, 1)
      reject(signal.reason)
    }
    const entry: QueueEntry = {
      kind: 'job',
      key,
      start() {
        signal.removeEventListener('abort', cancel)
        owners.set(key, token)
        void run()
      },
    }
    signal.addEventListener('abort', cancel, { once: true })
    queue.push(entry)
    drain()
    return promise
  }

  return { drain, schedule }
}

export async function runBrowserTasks<T extends BrowserTaskResult>(
  tasks: unknown,
  validate: (command: BrowserTaskCommand) => void,
  run: (command: BrowserTaskCommand, onStart: () => void) => Promise<T>,
  signal: AbortSignal,
): Promise<ParallelBrowserTasksResult> {
  const graph = browserTasks(tasks, validate)
  const start = performance.now()
  const elapsed = (): number => Math.round(performance.now() - start)
  const calls = new Map<string, Promise<BrowserTaskResult>>()

  function launch(id: string): Promise<BrowserTaskResult> {
    const existing = calls.get(id)
    if (existing) return existing
    const { command, dependsOn } = graph.get(id)!
    const operation = (async (): Promise<BrowserTaskResult> => {
      if (dependsOn.length) {
        const parents = await Promise.all(dependsOn.map(launch))
        if (parents.some(p => p.status !== 'completed')) return { id, status: 'blocked', dependsOn }
      }
      signal.throwIfAborted()
      let startMs: number | undefined
      try {
        const result = await run(command, () => { startMs = elapsed() })
        const status = result.quickDecision?.status || (result.control?.owner === 'human' ? 'needs_user'
          : command.steps ? 'needs_agent' : 'completed')
        return { ...result, id, status, startMs, endMs: elapsed() }
      } catch (e) {
        signal.throwIfAborted()
        const message = e instanceof Error ? e.message : String(e)
        const status = /User has control|控制权/.test(message) ? 'needs_user' : 'failed'
        return { id, tabId: command.tabId, startMs, endMs: elapsed(), status, error: message }
      }
    })()
    calls.set(id, operation)
    return operation
  }

  const results = await Promise.all([...graph.keys()].map(launch))
  signal.throwIfAborted()
  return { results, elapsedMs: elapsed(), untrustedWebContent: true }
}
