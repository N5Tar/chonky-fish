import { randomUUID } from 'node:crypto'

export interface ScopedObservation {
  readonly eventId: string
  readonly scope: string
  readonly streamId: string
  readonly seq: number
  readonly occurredAt: string
}

type ObservationInput<Event extends ScopedObservation> = Omit<Event, 'streamId' | 'seq' | 'occurredAt'>
type GapReason = 'overflow' | 'write-failed' | 'close-timeout'

export interface ObservationGapRange {
  readonly subject?: string
  readonly scope: string | null
  readonly streamId: string
  readonly firstSeq: number
  readonly lastSeq: number
  readonly eventCount: number
  readonly discontinuous: boolean
  readonly occurredAt: string
}

export interface ObservationPipelineOptions<Event extends ScopedObservation> {
  readonly gapSubject?: (event: Event) => string
  readonly maxQueue: number
  readonly maxGapScopes?: number
  readonly batchSize: number
  readonly flushIntervalMs: number
  readonly retryDelaysMs: readonly number[]
  readonly closeTimeoutMs: number
  readonly streamId?: string
  readonly writeBatch: (events: readonly Event[]) => void | Promise<void>
  readonly onGap?: (ranges: readonly ObservationGapRange[], reason: GapReason) => void
  readonly onListenerError?: (error: unknown) => void | Promise<void>
}

export interface ObservationPipeline<Event extends ScopedObservation> {
  readonly queued: number
  publish(event: ObservationInput<Event>): boolean
  bind<Input>(scope: (input: Input) => string, capture: (input: Input) => Omit<Event, keyof ScopedObservation> | undefined): (input: Input) => boolean
  subscribe(scope: string, listener: (event: Event) => void | Promise<void>): () => void
  flushNow(): boolean
  close(): Promise<boolean>
}

export interface ScopedEventBus<Event> {
  publish(scope: string, event: Event): void
  subscribe(scope: string, listener: (event: Event) => void | Promise<void>): () => void
  close(): void
}

/** Synchronous scoped delivery for live consumers; listener failures stay isolated. */
export function createScopedEventBus<Event>(options: {
  readonly onListenerError?: (error: unknown) => void | Promise<void>
} = {}): ScopedEventBus<Event> {
  const listeners = new Map<string, Set<(event: Event) => void | Promise<void>>>()
  let accepting = true
  const report = (error: unknown) => {
    try {
      const result = options.onListenerError?.(error)
      if (result && typeof result.then === 'function') void result.catch(() => {})
    } catch { /* Isolate error reporting from event delivery. */ }
  }
  return {
    publish(scope, event) {
      if (!accepting) return
      for (const listener of listeners.get(scope) ?? []) {
        try {
          const result = listener(structuredClone(event))
          if (result && typeof result.then === 'function') void result.catch(report)
        } catch (error) { report(error) }
      }
    },
    subscribe(scope, listener) {
      if (!accepting) return () => {}
      const scoped = listeners.get(scope) ?? new Set<(event: Event) => void | Promise<void>>()
      scoped.add(listener)
      listeners.set(scope, scoped)
      let subscribed = true
      return () => {
        if (!subscribed) return
        subscribed = false
        scoped.delete(listener)
        if (scoped.size === 0) listeners.delete(scope)
      }
    },
    close() { accepting = false; listeners.clear() },
  }
}

/** Per-host scoped event bus with bounded, batched, retrying persistence. */
export function createObservationPipeline<Event extends ScopedObservation>(
  options: ObservationPipelineOptions<Event>,
): ObservationPipeline<Event> {
  const eventBus = createScopedEventBus<Event>({ onListenerError: options.onListenerError })
  const queue: Event[] = []
  const pendingGaps = new Map<GapReason, Map<string, ObservationGapRange>>()
  const streamId = options.streamId ?? randomUUID()
  const maxGapScopes = Math.max(1, options.maxGapScopes ?? options.maxQueue)
  let sequence = 0
  let accepting = true
  let draining = false
  let stopDrain = false
  let inFlight: Event[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let drainPromise: Promise<void> | undefined
  let resolveDrain: (() => void) | undefined
  let gapsScheduled = false
  let flushScheduled = false
  let gapPersistenceFailed = false
  let closePromise: Promise<boolean> | undefined

  const flushGaps = () => {
    gapsScheduled = false
    for (const [reason, ranges] of pendingGaps) {
      pendingGaps.delete(reason)
      try { options.onGap?.([...ranges.values()], reason) } catch { gapPersistenceFailed = true }
    }
  }
  const gap = (events: readonly Event[], reason: GapReason) => {
    const ranges = pendingGaps.get(reason) ?? new Map<string, ObservationGapRange>()
    for (const event of events) {
      const { scope, streamId: sourceStream, seq, occurredAt } = event
      const subject = options.gapSubject?.(event)
      const key = JSON.stringify([scope, sourceStream, subject])
      const existing = ranges.get(key)
      if (existing) {
        ranges.set(key, {
          ...existing,
          firstSeq: Math.min(existing.firstSeq, seq),
          lastSeq: Math.max(existing.lastSeq, seq),
          eventCount: existing.eventCount + 1,
          discontinuous: existing.discontinuous || seq > existing.lastSeq + 1 || seq < existing.firstSeq,
        })
      } else if (ranges.size < maxGapScopes) {
        ranges.set(key, { scope, streamId: sourceStream, firstSeq: seq, lastSeq: seq, eventCount: 1,
          discontinuous: false, occurredAt, ...(subject ? { subject } : {}) })
      } else {
        const summaryKey = `*\u0000${sourceStream}`
        const summary = ranges.get(summaryKey)
        ranges.set(summaryKey, summary
          ? { ...summary, firstSeq: Math.min(summary.firstSeq, seq), lastSeq: Math.max(summary.lastSeq, seq),
            eventCount: summary.eventCount + 1, discontinuous: true }
          : { scope: null, streamId: sourceStream, firstSeq: seq, lastSeq: seq, eventCount: 1,
            discontinuous: true, occurredAt })
      }
    }
    pendingGaps.set(reason, ranges)
    if (!gapsScheduled) {
      gapsScheduled = true
      queueMicrotask(flushGaps)
    }
  }
  const finishDrain = () => {
    draining = false
    drainPromise = undefined
    resolveDrain?.()
    resolveDrain = undefined
  }
  const pump = () => {
    while (!stopDrain && queue.length) {
      const batch = queue.splice(0, options.batchSize)
      inFlight = batch
      let result: void | Promise<void>
      try { result = options.writeBatch(batch) }
      catch { retryOrGap(batch, 0); return }
      if (result && typeof result.then === 'function') {
        void result.then(() => batchDone(), () => retryOrGap(batch, 0))
        return
      }
      inFlight = []
    }
    if (stopDrain) inFlight = []
    finishDrain()
  }
  const batchDone = () => {
    inFlight = []
    pump()
  }
  const retryOrGap = (batch: readonly Event[], retryIndex: number) => {
    if (stopDrain) { inFlight = []; finishDrain(); return }
    const delay = options.retryDelaysMs[retryIndex]
    if (delay === undefined) {
      gap(batch, 'write-failed')
      inFlight = []
      pump()
      return
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (stopDrain) { inFlight = []; finishDrain(); return }
      let result: void | Promise<void>
      try { result = options.writeBatch(batch) }
      catch { retryOrGap(batch, retryIndex + 1); return }
      if (result && typeof result.then === 'function') {
        void result.then(() => batchDone(), () => retryOrGap(batch, retryIndex + 1))
      } else batchDone()
    }, delay)
  }
  const drain = (): Promise<void> => {
    if (draining) return drainPromise ?? Promise.resolve()
    draining = true
    drainPromise = new Promise<void>(resolve => { resolveDrain = resolve })
    const result = drainPromise
    pump()
    return result
  }
  const schedule = (delay: number) => {
    if (draining || queue.length === 0) return
    if (delay === 0) {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (flushScheduled) return
      flushScheduled = true
      queueMicrotask(() => { flushScheduled = false; void drain() })
      return
    }
    if (timer) return
    timer = setTimeout(() => { timer = undefined; void drain() }, delay)
  }
  const publish = (input: ObservationInput<Event>): boolean => {
    if (!accepting) return false
    // The spread already snapshots scalar fields. Only nested payloads need a deep copy.
    const fields = { ...input }
    const nested = Object.values(fields).some(value => value !== null &&
      (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol'))
    const event = Object.freeze(Object.assign(nested ? structuredClone(fields) : fields,
      { streamId, seq: ++sequence, occurredAt: new Date().toISOString() })) as Event
    const accepted = queue.length < options.maxQueue
    if (accepted) {
      queue.push(event)
      schedule(queue.length >= options.batchSize ? 0 : options.flushIntervalMs)
    } else gap([event], 'overflow')
    eventBus.publish(event.scope, event)
    return accepted
  }
  const closeInternal = async (): Promise<boolean> => {
    accepting = false
    eventBus.close()
    if (timer) clearTimeout(timer)
    timer = undefined
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => { timeoutId = setTimeout(() => resolve('timeout'), options.closeTimeoutMs) })
    const result = await Promise.race([drain().then(() => 'drained' as const), timeout])
    if (timeoutId) clearTimeout(timeoutId)
    if (result === 'timeout') {
      stopDrain = true
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = undefined
      gap([...inFlight, ...queue.splice(0)], 'close-timeout')
      inFlight = []
      finishDrain()
    }
    flushGaps()
    return result === 'drained' && !gapPersistenceFailed
  }

  return {
    get queued() { return queue.length + inFlight.length },
    publish,
    bind(scope, capture) {
      return input => {
        const payload = capture(input)
        if (!payload) return false
        return publish({ ...payload, eventId: randomUUID(), scope: scope(input) } as ObservationInput<Event>)
      }
    },
    subscribe: (scope, listener) => eventBus.subscribe(scope, listener),
    flushNow() {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (!draining) void drain()
      return queue.length === 0 && inFlight.length === 0
    },
    close() {
      closePromise ??= closeInternal()
      return closePromise
    },
  }
}
