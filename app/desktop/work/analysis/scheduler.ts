import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { locked } from '../database.ts'

export interface AnalysisClientOptions {
  readonly active: () => boolean
  readonly through: (threadId: string, key: string) => number | null | undefined
  readonly run: (threadId: string, key: string, through: number, signal: AbortSignal) => Promise<void>
  readonly onError?: (key: string, error: unknown) => void
}

export interface AnalysisSchedulerClient {
  schedule(threadId: string, key: string, ms?: number): void
  enqueue(threadId: string, key: string, through: number): void
  interrupt(threadId: string): void
  resume(): void
  cancel(key: string): void
  clear(): void
  dispose(): void
  idle(): Promise<void>
  readonly running: boolean
}

export interface AnalysisScheduler {
  register(options: AnalysisClientOptions): AnalysisSchedulerClient
}

interface Request {
  readonly threadId: string
  readonly through: number
}

interface Client {
  readonly options: AnalysisClientOptions
  readonly ready: Map<string, Request>
  readonly timers: Map<string, ReturnType<typeof setTimeout>>
  readonly timerThreads: Map<string, string>
  disposed: boolean
}

// Clients own their keys, timers, callbacks and work. This instance owns only
// the shared serial lane and the database-backed foreground/background gate.
export function createAnalysisScheduler({
  db, backgroundWaiting,
}: {
  readonly db: DatabaseSync
  readonly backgroundWaiting?: (threadId: string) => boolean
}): AnalysisScheduler {
  const clients = new Set<Client>()
  const busy = db.prepare(`SELECT threadId,status FROM turn WHERE status IN ${locked}`)
  let current: { readonly client: Client; readonly key: string; readonly request: Request; readonly controller: AbortController; readonly done: Promise<void> } | undefined

  function report(client: Client, key: string, error: unknown): void {
    try { client.options.onError?.(key, error) } catch { /* One consumer's reporter cannot block another. */ }
  }

  function drain(): void {
    if (current) return
    const candidates: Client[] = []
    for (const client of clients) {
      if (!client.ready.size) continue
      try {
        if (client.options.active()) candidates.push(client)
      } catch (error) {
        for (const key of client.ready.keys()) report(client, key, error)
        client.ready.clear()
      }
    }
    if (!candidates.length) return
    const held = new Set<string>()
    try {
      for (const row of busy.iterate()) {
        const threadId = String(row.threadId)
        if (row.status !== 'background' || backgroundWaiting?.(threadId)) return
        held.add(threadId)
      }
    } catch (error) {
      for (const client of candidates) {
        for (const key of client.ready.keys()) report(client, key, error)
        client.ready.clear()
      }
      return
    }
    for (const client of candidates) {
      const next = [...client.ready].find(([, request]) => !held.has(request.threadId))
      if (!next) continue
      const [key, request] = next
      const controller = new AbortController()
      const done = Promise.resolve().then(() => client.options.run(request.threadId, key, request.through, controller.signal))
        .catch(error => { if (!controller.signal.aborted) report(client, key, error) })
        .finally(() => {
          if (!controller.signal.aborted && client.ready.get(key) === request) client.ready.delete(key)
          current = undefined
          drain()
        })
      current = { client, key, request, controller, done }
      return
    }
  }

  function removeTimer(client: Client, key: string): void {
    const timer = client.timers.get(key)
    if (timer) clearTimeout(timer)
    client.timers.delete(key)
    client.timerThreads.delete(key)
  }

  function register(options: AnalysisClientOptions): AnalysisSchedulerClient {
    const client: Client = { options, ready: new Map(), timers: new Map(), timerThreads: new Map(), disposed: false }
    clients.add(client)
    function enqueue(threadId: string, key: string, through: number): void {
      if (client.disposed || !Number.isSafeInteger(through) || through <= 0) return
      if (through > (client.ready.get(key)?.through ?? 0)) client.ready.set(key, { threadId, through })
      drain()
    }
    return {
      schedule(threadId, key, ms = DESKTOP.work.memories.idleDelayMs) {
        if (client.disposed) return
        removeTimer(client, key)
        client.timerThreads.set(key, threadId)
        const timer = setTimeout(() => {
          client.timers.delete(key)
          client.timerThreads.delete(key)
          try {
            if (!options.active()) return
            const through = options.through(threadId, key)
            if (through != null) enqueue(threadId, key, through)
          } catch (error) { report(client, key, error) }
        }, ms)
        timer.unref()
        client.timers.set(key, timer)
      },
      enqueue,
      interrupt(threadId) {
        for (const [key] of client.timers) {
          if (client.timerThreads.get(key) === threadId) removeTimer(client, key)
        }
        // A foreground turn in any conversation preempts the one global analysis lane.
        current?.controller.abort()
      },
      resume: drain,
      cancel(key) {
        removeTimer(client, key)
        client.timerThreads.delete(key)
        client.ready.delete(key)
        if (current?.client === client && current.key === key) current.controller.abort()
      },
      clear() {
        for (const key of client.timers.keys()) removeTimer(client, key)
        client.timerThreads.clear()
        client.ready.clear()
        if (current?.client === client) current.controller.abort()
      },
      dispose() {
        this.clear()
        client.disposed = true
        clients.delete(client)
      },
      async idle() {
        while (current?.client === client) await current.done
      },
      get running() { return current?.client === client },
    }
  }

  return { register }
}
