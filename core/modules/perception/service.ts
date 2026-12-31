import { resolveConfig, type PerceptionConfigOverrides } from './config.ts'
import {
  RULE_VERSION,
  analyzeActivity,
  buildIntervals,
  computeFreshness,
  createWorkStreakTracker,
  shouldPersistSummary,
  type PerceptionActivitySummary,
  type PerceptionApp,
  type PerceptionFreshness,
  type PerceptionInterval,
  type PerceptionSample,
  type PerceptionWorkStreak,
} from './core.ts'

export interface PerceptionPublicError {
  code: string
  message: string
}

interface CodedError extends Error {
  code: string
  outcome?: string
}

const RESET_STREAK_STATES: ReadonlySet<string> = new Set(['stopped', 'stopping', 'stale', 'error', 'disposed', 'unsupported'])

function fault(code: string, message: string, outcome?: string): CodedError {
  const error: CodedError = Object.assign(new Error(message), { code })
  if (outcome !== undefined) error.outcome = outcome
  return error
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function errorMessageOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return undefined
}

const publicError = (error: unknown, code = 'PERCEPTION_ERROR'): PerceptionPublicError => ({
  code: errorCodeOf(error) || code,
  message: errorMessageOf(error) || '感知模块不可用',
})

function unrefTimer(handle: unknown): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref()
  }
}

export interface PerceptionCapabilities {
  supported: boolean
  reason?: string
}

export interface PerceptionCleanupResult {
  at: number
  samples: number
  summaries: number
  error: PerceptionPublicError | null
}

export interface PerceptionStoreCounts {
  samples: number
  summaries: number
  samplesFromMs: number | null
  summariesFromMs?: number | null
}

export interface PerceptionStorePort {
  insertSample(sample: PerceptionSample): boolean
  querySamples(options: { fromMs: number; toMs: number; nowMs: number; limit: number }): PerceptionSample[]
  insertSummary(summary: PerceptionActivitySummary): unknown
  querySummaries(options: Record<string, unknown>): unknown
  cleanup(options: { nowMs: number }): Promise<{ samples: number; summaries: number }> | { samples: number; summaries: number }
  getCounts(options: { nowMs: number }): PerceptionStoreCounts
  close(): void
}

export interface PerceptionPreferencesPort {
  read(): Promise<unknown> | unknown
  write(value: boolean): Promise<unknown> | unknown
}

export interface PerceptionCollectorCallbacks {
  binaryPath?: string
  supported: boolean
  now: () => number
  firstSampleTimeoutMs: number
  staleTimeoutMs: number
  onState(next: { state: string; runId?: string | null }): void
  onError(cause: unknown): void
  onSample(sample: PerceptionSample): void
}

export interface PerceptionCollectorPort {
  getStatus(): { state?: string; runId?: string | null }
  start(): Promise<unknown> | unknown
  stop(): Promise<unknown> | unknown
  dispose(): Promise<unknown> | unknown
}

export interface PerceptionServiceOptions<TTimer = ReturnType<typeof setInterval>> {
  store?: PerceptionStorePort
  binaryPath?: string
  capabilities?: PerceptionCapabilities
  config?: PerceptionConfigOverrides
  collectorFactory?: (options: PerceptionCollectorCallbacks) => PerceptionCollectorPort
  now?: () => number
  isEnabled?: () => boolean
  preferences?: PerceptionPreferencesPort
  setIntervalImpl?: (handler: () => void, timeout: number) => TTimer
  clearIntervalImpl?: (handle: TTimer | undefined) => void
}

export interface PerceptionTimelineItem extends PerceptionInterval {
  startMs: number
  endMs: number
  app: PerceptionApp | null
}

export interface PerceptionTimeline {
  items: PerceptionTimelineItem[]
  fromMs: number
  toMs: number
  availableFrom: number | null
  retentionLimited: boolean
  containsPriorRuns: boolean
}

export interface PerceptionStatus {
  state: string
  enabled: boolean
  latestSample: PerceptionSample | null
  analysisVersion: string
  observationScope: 'focused-application'
  lastAnalysisAt: number | null
  error: PerceptionPublicError | null
  capabilities: PerceptionCapabilities
  collectionPreference: { requested: boolean; loaded: boolean; error: PerceptionPublicError | null }
  retention: { rawTtlMs: number; summaryTtlMs: number }
  storage: PerceptionStoreCounts
  cleanup: PerceptionCleanupResult | null
}

export interface PerceptionService {
  initialize(): Promise<void>
  start(): Promise<unknown>
  pause(): Promise<{ state: string }>
  stop(): Promise<{ state: string }>
  suspendForMigration(): Promise<{ state: string }>
  adoptImportedPreference(): void
  getControlState(): { revision: number; requested: boolean }
  setRequested(requested: boolean, options?: { expectedRevision?: number; expectedRequested?: boolean }): Promise<unknown>
  getStatus(): PerceptionStatus
  getCurrent(): { data: PerceptionActivitySummary | null; freshness: PerceptionFreshness }
  getWorkStreak(): PerceptionWorkStreak | null
  getTimeline(options?: { fromMs?: number; toMs?: number }): PerceptionTimeline
  getSummaries(options?: Record<string, unknown>): unknown
  analyze(): void
  clean(): Promise<PerceptionCleanupResult | null>
  close(): Promise<void>
}

/** Host-independent module lifecycle. Construction never starts collection. */
export function createPerceptionService<TTimer = ReturnType<typeof setInterval>>({
  store,
  binaryPath,
  capabilities = { supported: true },
  config: overrides,
  collectorFactory,
  now = Date.now,
  isEnabled = () => true,
  preferences,
  setIntervalImpl,
  clearIntervalImpl,
}: PerceptionServiceOptions<TTimer> = {}): PerceptionService {
  const config = resolveConfig(overrides)
  if (typeof collectorFactory !== 'function') throw new TypeError('createPerceptionService requires a collectorFactory port')
  let state = capabilities.supported ? 'stopped' : 'unsupported'
  let latestSample: PerceptionSample | null = null
  let summary: PerceptionActivitySummary | null = null
  let savedSummary: PerceptionActivitySummary | null = null
  let error: PerceptionPublicError | null = null
  let cleanup: PerceptionCleanupResult | null = null
  const workStreak = createWorkStreakTracker({ config })
  let closed = false
  let closing: Promise<void> | null = null
  let cleaning: Promise<PerceptionCleanupResult | null> | null = null
  let initializing: Promise<void> | null = null
  let stopping: Promise<unknown> | null = null
  let haltReason: string | null = null
  let controlGeneration = 0
  let nativeAnalysisTimer: ReturnType<typeof setInterval> | undefined
  let nativeCleanupTimer: ReturnType<typeof setInterval> | undefined
  let customAnalysisTimer: TTimer | undefined
  let customCleanupTimer: TTimer | undefined
  let restoring: Promise<void> | undefined
  let preferenceTail: Promise<void> = Promise.resolve()
  let preferenceRead: Promise<void> | null = null
  let preferenceLoaded = false
  let preferenceRequested = false
  let preferenceError: PerceptionPublicError | null = null
  let manualControl = false
  let preferenceGeneration = 0

  function scheduleTimers(): void {
    if (setIntervalImpl) {
      customAnalysisTimer = setIntervalImpl(analyze, config.analysisIntervalMs)
      customCleanupTimer = setIntervalImpl(() => { void clean() }, config.cleanupIntervalMs)
      unrefTimer(customAnalysisTimer)
      unrefTimer(customCleanupTimer)
    } else {
      nativeAnalysisTimer = setInterval(analyze, config.analysisIntervalMs)
      nativeCleanupTimer = setInterval(() => { void clean() }, config.cleanupIntervalMs)
      nativeAnalysisTimer.unref?.()
      nativeCleanupTimer.unref?.()
    }
  }
  function stopTimers(): void {
    if (setIntervalImpl) {
      if (clearIntervalImpl) {
        clearIntervalImpl(customAnalysisTimer)
        clearIntervalImpl(customCleanupTimer)
      } else {
        if (typeof customAnalysisTimer === 'number') clearInterval(customAnalysisTimer)
        if (typeof customCleanupTimer === 'number') clearInterval(customCleanupTimer)
      }
      customAnalysisTimer = undefined
      customCleanupTimer = undefined
    } else {
      clearInterval(nativeAnalysisTimer)
      clearInterval(nativeCleanupTimer)
      nativeAnalysisTimer = undefined
      nativeCleanupTimer = undefined
    }
  }

  function preferenceOperation(fn: () => Promise<void>): Promise<void> {
    const next = preferenceTail.then(fn)
    preferenceTail = next.then(() => undefined, () => undefined)
    return next
  }
  function loadPreference(): Promise<void> {
    if (!preferenceRead) {
      preferenceRead = preferenceOperation(async () => {
        try {
          const value = preferences ? await preferences.read() : false
          if (typeof value !== 'boolean') throw fault('PREFERENCE_INVALID', '采集偏好无效，未自动开始采集')
          preferenceRequested = value
          preferenceLoaded = true
          preferenceError = null
        } catch (cause) {
          preferenceLoaded = true
          preferenceRequested = false
          preferenceError = publicError(cause, 'PREFERENCE_READ_FAILED')
          error = preferenceError
          if (!closed) { haltReason = 'preference'; state = 'error' }
        }
      })
    }
    return preferenceRead
  }
  function savePreference(value: boolean, generation: number): Promise<void> {
    return preferenceOperation(async () => {
      // Public controls check admission before enqueueing. Once accepted, their
      // intent must drain even if plugin shutdown begins before this write runs.
      // Only a newer explicit user control may supersede intent persistence.
      // Internal collector/storage halts must not cancel a queued user-off write.
      if (generation !== preferenceGeneration) throw fault('CANCELLED', '采集控制请求已被新的操作取代')
      try {
        if (preferences) await preferences.write(value)
        preferenceRequested = value
        preferenceLoaded = true
        if (preferenceError && error?.code === preferenceError.code) error = null
        preferenceError = null
      } catch (cause) {
        preferenceError = publicError(cause, 'PREFERENCE_WRITE_FAILED')
        await stopWithError(cause, 'PREFERENCE_WRITE_FAILED')
        throw cause
      }
    })
  }
  const collector = collectorFactory({
    binaryPath,
    supported: capabilities.supported,
    now,
    firstSampleTimeoutMs: config.sampleStaleMs,
    staleTimeoutMs: config.sampleStaleMs,
    onState(next) {
      if (closed || haltReason) return
      state = next.state
      if (RESET_STREAK_STATES.has(next.state)) workStreak.reset()
    },
    onError(cause) {
      error ||= publicError(cause, 'COLLECTOR_ERROR')
      state = 'error'
    },
    onSample(sample) {
      if (closed || haltReason || !isEnabled()) throw fault('UNAVAILABLE', '采集已停止或模块已禁用')
      try {
        if (store?.insertSample(sample)) {
          latestSample = sample
          workStreak.observe(sample)
        }
      } catch (cause) {
        error = publicError(cause, 'STORAGE_ERROR')
        state = 'error'
        throw cause
      }
    },
  })
  const assertOpen = (): void => { if (closed) throw fault('UNAVAILABLE', '感知模块已关闭') }
  const activeStore = (): PerceptionStorePort => {
    if (!store) throw new TypeError('Perception store is required')
    return store
  }
  function expireMemory(time: number): void {
    if (summary && time - summary.analyzedAt >= config.summaryTtlMs) summary = null
    if (latestSample && time - latestSample.receivedAtMs >= config.rawTtlMs) latestSample = null
  }
  const stopWithError = async (cause: unknown, code: string): Promise<void> => {
    const generation = ++controlGeneration
    error = publicError(cause, code)
    haltReason = 'error'
    state = 'error'
    const pending = stopping || Promise.resolve(collector.stop())
    stopping = pending
    try { await pending } finally { if (stopping === pending) stopping = null }
    if (!closed && generation === controlGeneration) state = 'error'
  }
  function analyze(): void {
    if (closed || haltReason || !latestSample) return
    if (!isEnabled()) { void halt('paused'); return } // Internal disable preserves the user's saved intent.
    const currentSample = latestSample
    if (state !== 'running' || now() - currentSample.receivedAtMs > config.sampleStaleMs) return
    if (summary?.sourceRunId === currentSample.runId && summary?.sourceSeq === currentSample.seq) return
    try {
      const time = now()
      // Preserve history, but never let an old/possibly faulty collector run
      // populate a fresh run's decision window after pause, restart or repair.
      const samples = activeStore().querySamples({ fromMs: time - 910_000, toMs: time, nowMs: time, limit: 2000 })
        .filter(sample => sample.runId === currentSample.runId)
      const next = analyzeActivity(samples, { nowMs: time, previous: summary, config })
      if (next && shouldPersistSummary(next, savedSummary)) {
        try { activeStore().insertSummary(next); savedSummary = next } catch (cause) { void stopWithError(cause, 'STORAGE_ERROR'); return }
      }
      summary = next
      error = null
    } catch (cause) {
      error = publicError(cause, 'ANALYSIS_ERROR')
      // Analysis failure never disables retention cleanup.
    }
  }
  async function clean(): Promise<PerceptionCleanupResult | null> {
    if (closed) return null
    if (cleaning) return cleaning
    cleaning = (async () => {
      const time = now()
      try {
        const result = await activeStore().cleanup({ nowMs: time })
        cleanup = { at: time, ...result, error: null }
        expireMemory(time)
        return cleanup
      } catch (cause) {
        cleanup = { at: time, samples: 0, summaries: 0, error: publicError(cause, 'CLEANUP_ERROR') }
        await stopWithError(cause, 'CLEANUP_ERROR')
        return cleanup
      } finally {
        cleaning = null
      }
    })()
    return cleaning
  }
  async function startCollector(generation: number): Promise<unknown> {
    assertOpen()
    if (generation !== controlGeneration) throw fault('CANCELLED', '开始采集已取消')
    if (!isEnabled()) throw fault('UNAVAILABLE', '感知模块已禁用')
    if (!capabilities.supported) throw fault('UNSUPPORTED', capabilities.reason || '此平台不支持采集')
    if (stopping) throw fault('CANCELLED', '采集器正在停止，请稍后重试')
    if (state === 'running' || state === 'starting' || state === 'stale') return collector.start()
    await clean()
    assertOpen()
    if (!isEnabled()) throw fault('UNAVAILABLE', '感知模块已禁用')
    if (generation !== controlGeneration) throw fault('CANCELLED', '开始采集已取消')
    if (cleanup?.error) throw fault('STORAGE_ERROR', '过期数据清理失败，请修复后重试')
    haltReason = null
    error = null
    latestSample = null
    summary = null
    savedSummary = null
    workStreak.reset()
    try { return await collector.start() } catch (cause) {
      if (!closed && !haltReason) { state = 'error'; error = publicError(cause, 'COLLECTOR_ERROR') }
      throw cause
    }
  }
  async function start(): Promise<unknown> {
    assertOpen()
    if (!isEnabled()) throw fault('UNAVAILABLE', '感知模块已禁用')
    if (!capabilities.supported) throw fault('UNSUPPORTED', capabilities.reason || '此平台不支持采集')
    if (stopping) throw fault('CANCELLED', '采集器正在停止，请稍后重试')
    manualControl = true
    const generation = ++controlGeneration
    const intent = ++preferenceGeneration
    await savePreference(true, intent)
    return startCollector(generation)
  }
  async function halt(next: string): Promise<{ state: string }> {
    assertOpen()
    const generation = ++controlGeneration
    haltReason = next
    state = next
    const pending = stopping || Promise.resolve(collector.stop())
    stopping = pending
    try { await pending } finally { if (stopping === pending) stopping = null }
    if (!closed && generation === controlGeneration) state = next
    return { state }
  }
  async function userHalt(next: string): Promise<{ state: string }> {
    assertOpen()
    manualControl = true
    // Stop admission immediately, even if a previous start/preference read is pending.
    const intent = ++preferenceGeneration
    const halted = halt(next)
    const saved = savePreference(false, intent)
    const results = await Promise.allSettled([halted, saved])
    for (const result of results) {
      if (result.status === 'rejected' && errorCodeOf(result.reason) !== 'CANCELLED') throw result.reason
    }
    if (!closed && intent === preferenceGeneration && !preferenceError) { haltReason = next; state = next }
    return { state }
  }
  const pause = (): Promise<{ state: string }> => userHalt('paused')
  const stop = (): Promise<{ state: string }> => userHalt(capabilities.supported ? 'stopped' : 'unsupported')
  // Host migration already owns the persistence lock. Quiesce the collector
  // without calling a user control (which would try to write that locked file).
  async function suspendForMigration(): Promise<{ state: string }> {
    assertOpen()
    manualControl = true
    ++preferenceGeneration
    return halt(capabilities.supported ? 'stopped' : 'unsupported')
  }
  // Only after migration has published its disabled collection preference.
  // No disk access here: that write belongs to the migration transaction.
  function adoptImportedPreference(): void {
    assertOpen()
    ++preferenceGeneration
    preferenceRequested = false
    preferenceLoaded = true
    if (preferenceError && error?.code === preferenceError.code) error = null
    preferenceError = null
  }
  // Compare and reserve a user control in one synchronous turn. Existing controls
  // reserve preferenceGeneration before their first await, preventing stale Hello
  // requests from overwriting a newer settings-page choice.
  function getControlState(): { revision: number; requested: boolean } {
    return { revision: preferenceGeneration, requested: preferenceRequested }
  }
  function setRequested(requested: boolean, { expectedRevision, expectedRequested }: { expectedRevision?: number; expectedRequested?: boolean } = {}): Promise<unknown> {
    if (typeof requested !== 'boolean' || expectedRevision !== preferenceGeneration || expectedRequested !== preferenceRequested) {
      throw fault('STALE_TARGET', '采集选择已变更，请重新确认', 'not_applied')
    }
    return requested ? start() : stop()
  }
  function getCurrent(): { data: PerceptionActivitySummary | null; freshness: PerceptionFreshness } {
    const time = now()
    expireMemory(time)
    const freshness = computeFreshness({
      nowMs: time,
      status: isEnabled() ? state : 'stopped',
      runId: collector.getStatus().runId,
      sample: latestSample,
      summary,
      config,
    })
    return { data: summary, freshness }
  }
  function getWorkStreak(): PerceptionWorkStreak | null {
    const time = now()
    if (closed || !isEnabled() || state !== 'running' || !latestSample || time < latestSample.receivedAtMs || time - latestSample.receivedAtMs > config.sampleStaleMs) {
      workStreak.reset()
      return null
    }
    return workStreak.snapshot({ nowMs: time, sampleStaleMs: config.sampleStaleMs })
  }
  function getStatus(): PerceptionStatus {
    const time = now()
    expireMemory(time)
    let visibleState = state
    if (state === 'running' && (!latestSample || time - latestSample.receivedAtMs > config.sampleStaleMs)) visibleState = 'stale'
    return {
      state: closed ? 'disposed' : visibleState,
      enabled: isEnabled(),
      latestSample,
      analysisVersion: RULE_VERSION,
      observationScope: 'focused-application',
      lastAnalysisAt: summary?.analyzedAt ?? null,
      error,
      capabilities,
      collectionPreference: { requested: preferenceRequested, loaded: preferenceLoaded, error: preferenceError },
      retention: { rawTtlMs: config.rawTtlMs, summaryTtlMs: config.summaryTtlMs },
      storage: activeStore().getCounts({ nowMs: time }),
      cleanup,
    }
  }
  function getTimeline({ fromMs = now() - config.rawTtlMs, toMs = now() }: { fromMs?: number; toMs?: number } = {}): PerceptionTimeline {
    assertOpen()
    const time = now()
    const actualFrom = Math.max(fromMs, time - config.rawTtlMs)
    const samples = activeStore().querySamples({ fromMs: actualFrom - 10_000, toMs, nowMs: time, limit: 2000 })
    const counts = activeStore().getCounts({ nowMs: time })
    const activeRun = collector.getStatus().runId
    const containsPriorRuns = samples.some(sample => sample.runId !== activeRun)
    if (actualFrom >= toMs) {
      return { items: [], fromMs, toMs, availableFrom: counts.samplesFromMs, retentionLimited: true, containsPriorRuns: false }
    }
    const rawItems = buildIntervals(samples, { nowMs: time, fromMs: actualFrom, toMs, config })
    const items = new Array<PerceptionTimelineItem>(rawItems.length)
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i]
      items[i] = { ...item, startMs: item.fromMs, endMs: item.toMs, app: item.foregroundApp ?? null }
    }
    return { items, fromMs: actualFrom, toMs, availableFrom: counts.samplesFromMs, retentionLimited: actualFrom > fromMs, containsPriorRuns }
  }
  function getSummaries(options: Record<string, unknown> = {}): unknown {
    assertOpen()
    return activeStore().querySummaries({ ...options, nowMs: now() })
  }
  function initialize(): Promise<void> {
    if (initializing) return initializing
    initializing = (async () => {
      await clean()
      if (closed) return
      await loadPreference()
      if (closed) return
      scheduleTimers()
      if (!manualControl && !preferenceError && !cleanup?.error && preferenceRequested && capabilities.supported && isEnabled()) {
        const generation = controlGeneration
        // Do not block the HTTP controls waiting for the collector's first sample.
        restoring = startCollector(generation).then(() => undefined, (cause: unknown) => {
          if (!closed && generation === controlGeneration && errorCodeOf(cause) !== 'CANCELLED') {
            error = publicError(cause, 'COLLECTOR_ERROR')
            state = 'error'
          }
        })
      }
    })()
    return initializing
  }
  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    state = 'disposed'
    ++controlGeneration
    stopTimers()
    closing = (async () => {
      await collector.dispose()
      if (restoring) await restoring
      if (cleaning) await cleaning
      await preferenceTail
      activeStore().close()
    })()
    return closing
  }
  return {
    initialize, start, pause, stop, suspendForMigration, adoptImportedPreference,
    getControlState, setRequested, getStatus, getCurrent, getWorkStreak,
    getTimeline, getSummaries, analyze, clean, close,
  }
}
