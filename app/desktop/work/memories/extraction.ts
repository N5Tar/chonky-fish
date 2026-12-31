import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { consumeEpisodeEvent } from '../../../shared/adapters/memory/episode-events.ts'
import type { EpisodeEventSnapshot, EpisodeMessagePart } from '../../../shared/adapters/memory/episode-events.ts'
import type { EpisodeClient } from '../../../shared/storage/memory/episode-client.ts'
import type { ResidentStore } from '../../../shared/storage/memory/resident.ts'
import { extractZonedMemory } from '../../modules/episode-memory.ts'
import { locked } from '../database.ts'
import type { HistoryImportRequest } from './history.ts'
import { idleExtraction } from './idle-extraction.ts'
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
  readonly transaction: <T>(action: () => T) => T
  readonly textGeneration?: TextGenerationPort | null
  readonly inputs: PendingInputs
  readonly active: () => boolean
  readonly available: (threadId: string) => { readonly projectId: string } | false | undefined
  readonly backgroundWaiting?: (threadId: string) => boolean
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
  readonly running: boolean
  readonly failureReason: string
  readonly storageError: ExtractionStorageError | null
  idle(): Promise<void>
}

interface ExtractionRequest {
  readonly threadId: string
  readonly through: number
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
  db, transaction, textGeneration, inputs, active, available, backgroundWaiting,
  streamOf, storeFor, residentFor, count, recordCount, notify,
}: ExtractionOptions): ExtractionController {
  const ready = new Map<string, ExtractionRequest>()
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
  const busy = db.prepare(`SELECT threadId,status FROM turn WHERE status IN ${locked}`)
  let current: { readonly stream: string; readonly controller: AbortController; readonly done: Promise<void> } | undefined
  const runPrompt = textGeneration?.runPrompt?.bind(textGeneration)
  const scheduler = runPrompt ? idleExtraction({
    db, active, enqueue, onError(stream, error) { recordFailure(stream, 'storage', 'idle_schedule', error); notify() },
  }) : undefined

  // Capture only a sequence number. Later turns keep their own idle delay and
  // explicit writes can remove their source before this request resumes.
  function enqueue(threadId: string, stream: string | undefined, exclude?: string, through: number | null | undefined = stream ? inputs.last(stream, exclude) : undefined): void {
    if (!stream) return
    if (through && through > (ready.get(stream)?.through ?? 0)) ready.set(stream, { threadId, through })
    drain()
  }
  function drain(): void {
    if (current || !ready.size || !active() || !runPrompt) return
    // A parked server holds its own stream in order, but does not occupy the foreground.
    const held = new Set<string>()
    for (const row of busy.iterate()) {
      const threadId = String(row.threadId)
      if (row.status !== 'background' || backgroundWaiting?.(threadId)) return
      held.add(threadId)
    }
    let next: [string, ExtractionRequest] | undefined
    for (const entry of ready) {
      if (!held.has(entry[1].threadId)) {
        next = entry
        break
      }
    }
    if (!next) return
    const [stream, request] = next
    const { threadId, through } = request
    const controller = new AbortController()
    const { signal } = controller
    const project = available(threadId)
    const projectId = project ? project.projectId : undefined
    const valid = (): boolean => {
      if (signal.aborted || !projectId || streamOf(threadId) !== stream) return false
      const currentProject = available(threadId)
      return !!currentProject && currentProject.projectId === projectId
    }
    let stage = 'storage', storageStep = 'inputs_read'
    const done = Promise.resolve().then(async () => {
      if (!valid() || !projectId) return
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
    }).catch(error => {
      if (!signal.aborted) recordFailure(stream, stage, stage === 'storage' ? storageStep : '', error)
    }).finally(() => {
      // An interrupted request stays at the head. If an idle timer extended
      // this stream while it ran, the newer request still needs a turn.
      if (!signal.aborted && ready.get(stream) === request) ready.delete(stream)
      current = undefined
      drain()
      notify()
    })
    current = { stream, controller, done }
  }
  return {
    interrupt(threadId) {
      scheduler?.cancel(streamOf(threadId))
      current?.controller.abort()
    },
    detach(stream) {
      scheduler?.cancel(stream)
      ready.delete(stream)
      if (lastStorageError?.stream === stream) lastStorageError = null
      if (current?.stream === stream) {
        current.controller.abort()
        return current.done
      }
    },
    compact({ threadId, exclude }) {
      if (scheduler && active()) enqueue(threadId, streamOf(threadId), exclude)
    },
    importHistory(requests) {
      for (const { threadId, stream, through } of requests) enqueue(threadId, stream, undefined, through)
    },
    schedule(threadId) {
      if (!scheduler || !active()) return
      const stream = streamOf(threadId)
      if (stream && inputs.has(stream)) scheduler.schedule(threadId, stream)
      drain()
    },
    restore() { scheduler?.restore() },
    modelChanged() {
      // Aborted requests stay queued. The single worker restarts with the new selection.
      current?.controller.abort()
      scheduler?.restore()
    },
    pause() {
      scheduler?.clear()
      ready.clear()
      current?.controller.abort()
    },
    get running() { return !!current },
    get failureReason() {
      const value = failed.get()?.failureReason
      return typeof value === 'string' ? value : ''
    },
    get storageError() {
      return lastStorageError && failed.get()?.failureReason === 'storage'
        ? { step: lastStorageError.step, code: lastStorageError.code }
        : null
    },
    async idle() { while (current) await current.done },
  }
}
