import { DESKTOP } from '../../../../core/contracts/spec.js'
import { consumeEpisodeEvent } from '../../../shared/adapters/memory/episode-events.js'
import { extractZonedMemory } from '../../modules/episode-memory.js'
import { locked } from '../database.js'
import { idleExtraction } from './idle-extraction.js'

function safeErrorCode(error) {
  const code = error?.code
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code
  if (typeof error?.message === 'string' && /^(EPISODE|RESIDENT|INVALID|MISSING|STALE|CYCLIC|PRIVATE)_[A-Z0-9_]{0,48}$/.test(error.message)) {
    return error.message
  }
  if (typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(error.name)) return error.name
  return 'UNKNOWN'
}

// Compaction and idle drain the same stream in message order. The generator
// chooses the model for this run, independently of how each message arrived.
export function extraction({ db, transaction, textGeneration, inputs, active, available, backgroundWaiting,
  streamOf, storeFor, residentFor, count, recordCount, notify }) {
  const ready = new Map()
  const setFailure = db.prepare('UPDATE episodeStream SET failureReason=? WHERE id=? AND threadId IS NOT NULL')
  const failed = db.prepare(`SELECT failureReason FROM episodeStream s WHERE s.threadId IS NOT NULL
    AND failureReason IN ('model','storage') AND EXISTS (SELECT 1 FROM episodeInput WHERE stream=s.id) LIMIT 1`)
  let lastStorageError = null
  function recordFailure(stream, reason, step = '', error) {
    // Store only the stage in SQLite and keep only allowlisted { step, code } diagnostics in memory.
    if (reason === 'storage') lastStorageError = { stream, step: step || 'unknown', code: safeErrorCode(error) }
    else if (lastStorageError?.stream === stream) lastStorageError = null
    try { transaction(() => setFailure.run(reason, stream)) }
    catch { /* The work database itself may be unavailable. Never block the next stream. */ }
  }
  const busy = db.prepare(`SELECT threadId,status FROM turn WHERE status IN ${locked}`)
  let current
  const scheduler = textGeneration?.runPrompt && idleExtraction({
    db, active, enqueue, onError(stream, error) { recordFailure(stream, 'storage', 'idle_schedule', error); notify() },
  })

  // Capture only a sequence number. Later turns keep their own idle delay and
  // explicit writes can remove their source before this request resumes.
  function enqueue(threadId, stream, exclude, through = stream && inputs.last(stream, exclude)) {
    if (!stream) return
    if (through && through > (ready.get(stream)?.through ?? 0)) ready.set(stream, { threadId, through })
    drain()
  }
  function drain() {
    if (current || !ready.size || !active()) return
    // A parked server holds its own stream in order, but does not occupy the foreground.
    const held = new Set()
    for (const { threadId, status } of busy.iterate()) {
      if (status !== 'background' || backgroundWaiting?.(threadId)) return
      held.add(threadId)
    }
    const next = ready.entries().find(([, request]) => !held.has(request.threadId))
    if (!next) return
    const [stream, request] = next
    const { threadId, through } = request
    const controller = new AbortController()
    const { signal } = controller
    const projectId = available(threadId)?.projectId
    const valid = () => !signal.aborted && !!projectId && streamOf(threadId) === stream &&
      available(threadId)?.projectId === projectId
    let stage = 'storage', storageStep = 'inputs_read'
    const done = Promise.resolve().then(async () => {
      if (!valid()) return
      const messages = inputs.read(stream, through)
      if (!messages.length) return
      notify()
      const residentStore = residentFor(projectId)
      async function extract(messages) {
        const resident = residentStore.read()
        stage = 'model'
        const batch = await extractZonedMemory(messages, { resident, signal, responseRetries: DESKTOP.work.memories.responseRetries },
          (prompt, input) => textGeneration.runPrompt('memory', prompt + '\n' + input, { signal, projectId }))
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
          recordCount?.(stream, result)
        },
        onCommit(result, batch) {
          storageStep = 'db_commit'
          transaction(() => {
            count(stream, result)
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
    get failureReason() { return failed.get()?.failureReason ?? '' },
    get storageError() {
      return lastStorageError && failed.get()?.failureReason === 'storage'
        ? { step: lastStorageError.step, code: lastStorageError.code }
        : null
    },
    async idle() { while (current) await current.done },
  }
}
