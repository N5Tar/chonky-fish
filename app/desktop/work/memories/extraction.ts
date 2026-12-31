import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { consumeEpisodeEvent } from '../../../shared/adapters/memory/episode-events.ts'
import type { EpisodeEventSnapshot, EpisodeMessagePart } from '../../../shared/adapters/memory/episode-events.ts'
import type { EpisodeClient } from '../../../shared/storage/memory/episode-client.ts'
import type { ResidentStore } from '../../../shared/storage/memory/resident.ts'
import { extractZonedMemory } from '../../modules/episode-memory.ts'
import { remainingIdleMs } from './algorithms/idle.ts'
import type { AnalysisScheduler } from '../analysis/scheduler.ts'
import type { HistoryImportRequest } from './history.ts'
import type { PendingInputs } from './pending-inputs.ts'

export interface ExtractionStorageError {
  readonly step: string
  readonly code: string
}

export interface TextGenerationPort {
  runPrompt?(
    task: string,
    prompt: string,
    options: { readonly signal: AbortSignal; readonly projectId: string },
  ): Promise<string>
}

export interface ExtractionOptions {
  readonly db: DatabaseSync
  readonly analysisScheduler: AnalysisScheduler
  readonly transaction: <T>(action: () => T) => T
  readonly textGeneration?: TextGenerationPort | null
  readonly inputs: PendingInputs
  readonly active: () => boolean
  readonly available: (threadId: string) => { readonly projectId: string } | false | undefined
  readonly streamOf: (threadId: string) => string | undefined
  readonly storeFor: (stream: string) => EpisodeClient
  readonly residentFor: (projectId: string) => ResidentStore
  readonly count: (stream: string, result: EpisodeEventSnapshot) => void
  readonly recordCount?: (stream: string, result: EpisodeEventSnapshot) => void
  readonly notify: (projectId?: string) => void
}

export interface ExtractionController {
  interrupt(threadId: string): void
  detach(stream: string): Promise<void> | undefined
  compact(input: { readonly threadId: string; readonly exclude?: string }): void
  importHistory(requests: readonly HistoryImportRequest[]): void
  schedule(threadId: string): void
  restore(): void
  modelChanged(): void
  pause(): void
  close(): void
  readonly running: boolean
  readonly failureReason: string
  readonly storageError: ExtractionStorageError | null
  idle(): Promise<void>
}

function safeErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code
  const message = error && typeof error === 'object' && 'message' in error ? error.message : undefined
  if (typeof message === 'string' && /^(EPISODE|RESIDENT|INVALID|MISSING|STALE|CYCLIC|PRIVATE)_[A-Z0-9_]{0,48}$/.test(message)) {
    return message
  }
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined
  if (typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) return name
  return 'UNKNOWN'
}

// Compaction and idle drain the same stream in message order. The generator
// chooses the model for this run, independently of how each message arrived.
export function extraction({
  db, analysisScheduler, transaction, textGeneration, inputs, active, available,
  streamOf, storeFor, residentFor, count, recordCount, notify,
}: ExtractionOptions): ExtractionController {
  const setFailure = db.prepare('UPDATE episodeStream SET failureReason=? WHERE id=? AND threadId IS NOT NULL')
  const failed = db.prepare(`SELECT failureReason FROM episodeStream s WHERE s.threadId IS NOT NULL
    AND failureReason IN ('model','storage') AND EXISTS (SELECT 1 FROM episodeInput WHERE stream=s.id) LIMIT 1`)
  let lastStorageError: { readonly stream: string; readonly step: string; readonly code: string } | null = null
  function recordFailure(stream: string, reason: string, step = '', error?: unknown): void {
    // Store only the stage in SQLite and keep only allowlisted { step, code } diagnostics in memory.
    if (reason === 'storage') lastStorageError = { stream, step: step || 'unknown', code: safeErrorCode(error) }
    else if (lastStorageError?.stream === stream) lastStorageError = null
    try { transaction(() => setFailure.run(reason, stream)) }
    catch { /* The work database itself may be unavailable. Never block the next stream. */ }
  }
  function restore(): void {
    if (!runPrompt || !active()) return
    const rows = db.prepare(`SELECT s.id,s.threadId,(SELECT max(updatedAt) FROM turn WHERE threadId=s.threadId) updatedAt
      FROM episodeStream s WHERE s.threadId IS NOT NULL AND EXISTS(SELECT 1 FROM episodeInput WHERE stream=s.id)`).all()
    for (const row of rows) {
      const threadId = String(row.threadId), stream = String(row.id)
      scheduler.schedule(threadId, stream, remainingIdleMs(String(row.updatedAt ?? ''), Date.now(), DESKTOP.work.memories.idleDelayMs))
    }
  }
  const runPrompt = textGeneration?.runPrompt?.bind(textGeneration)
  let runningThread: string | undefined
  const scheduler = analysisScheduler.register({
    active: () => !!runPrompt && active(),
    through: threadId => {
      const stream = streamOf(threadId)
      return stream ? inputs.last(stream) : undefined
    },
    async run(threadId, stream, through, signal) {
      runningThread = threadId
      const project = available(threadId)
      const projectId = project ? project.projectId : undefined
      const valid = (): boolean => {
        if (signal.aborted || !projectId || streamOf(threadId) !== stream) return false
        const currentProject = available(threadId)
        return !!currentProject && currentProject.projectId === projectId
      }
      let stage = 'storage', storageStep = 'inputs_read'
      try {
        if (!valid() || !projectId || !runPrompt) return
        const messages = inputs.read(stream, through)
        if (!messages.length) return
        notify()
        const residentStore = residentFor(projectId)
        async function extract(batchMessages: readonly (typeof messages[number] & EpisodeMessagePart)[]) {
          const resident = residentStore.read()
          stage = 'model'
          const batch = await extractZonedMemory(
            batchMessages,
            { resident, signal, responseRetries: DESKTOP.work.memories.responseRetries },
            (prompt, input) => runPrompt!('memory', prompt + '\n' + input, { signal, projectId: projectId! }),
          )
          stage = 'storage'
          storageStep = 'resident_apply'
          if (batch.resident.length && valid()) {
            try { residentStore.apply(batch.resident) }
            finally { notify(projectId) }
          }
          storageStep = 'resident_classify'
          if (batch.classifications?.length && valid()) {
            try { residentStore.classify(batch.classifications) }
            finally { notify(projectId) }
          }
          storageStep = 'episode_store'
          return batch.events
        }
        storageStep = 'episode_store'
        await consumeEpisodeEvent({ sessionId: threadId, epoch: stream, messages }, {
          signal, enabled: valid, store: storeFor(stream), extract,
          onInterruptedWrite(result) {
            storageStep = 'db_commit'
            if (result) recordCount?.(stream, result)
          },
          onCommit(result, batch) {
            storageStep = 'db_commit'
            transaction(() => {
              if (result) count(stream, result)
              inputs.commit(stream, batch)
              setFailure.run(null, stream)
            })
            if (lastStorageError?.stream === stream) lastStorageError = null
            storageStep = 'episode_store'
          },
        })
      } catch (error) {
        if (!signal.aborted) recordFailure(stream, stage, stage === 'storage' ? storageStep : '', error)
      } finally {
        runningThread = undefined
        notify()
      }
    },
    onError(stream, error) { recordFailure(stream, 'storage', 'analysis_schedule', error); notify() },
  })

  // Capture only a sequence number. Later turns keep their own idle delay and
  // explicit writes can remove their source before this request resumes.
  return {
    interrupt(threadId) {
      scheduler.interrupt(threadId)
    },
    detach(stream) {
      scheduler.cancel(stream)
      if (lastStorageError?.stream === stream) lastStorageError = null
      return scheduler.running ? scheduler.idle() : undefined
    },
    compact({ threadId, exclude }) {
      const stream = streamOf(threadId)
      const through = stream ? inputs.last(stream, exclude) : undefined
      if (stream && through != null && active()) scheduler.enqueue(threadId, stream, through)
    },
    importHistory(requests) {
      for (const { threadId, stream, through } of requests) scheduler.enqueue(threadId, stream, through)
    },
    schedule(threadId) {
      if (!runPrompt || !active()) return
      const stream = streamOf(threadId)
      if (stream && inputs.has(stream)) scheduler.schedule(threadId, stream)
      scheduler.resume()
    },
    restore,
    modelChanged() {
      // Aborted requests stay at the head and restart with the selected model.
      if (runningThread) scheduler.interrupt(runningThread)
      scheduler.resume()
      restore()
    },
    pause() {
      scheduler.clear()
    },
    close() { scheduler.dispose() },
    get running() { return runningThread !== undefined },
    get failureReason() {
      const value = failed.get()?.failureReason
      return typeof value === 'string' ? value : ''
    },
    get storageError() {
      return lastStorageError && failed.get()?.failureReason === 'storage'
        ? { step: lastStorageError.step, code: lastStorageError.code }
        : null
    },
    idle() { return scheduler.idle() },
  }
}
