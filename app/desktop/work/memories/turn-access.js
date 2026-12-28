import { EPISODES } from '../../../../core/contracts/spec.js'
import { formatResidentMemory } from '../../../../core/modules/memory/algorithms/resident-format.js'
import { resolveSessionWorkTopics } from '../../../../core/modules/memory/algorithms/work-topics.js'
import { sourceKey } from '../../../shared/adapters/memory/episode-events.js'
import { createEpisodeTurn } from '../../modules/episode-memory.js'
import { isNativeCommand } from '../algorithms/composer.js'
import { searchWorkEpisodes } from './companion-read.js'
import { ownerText } from './pending-inputs.js'

const disabled = () => ({ ok: false, error: 'EPISODE_DISABLED' })

// A command writing another stream still belongs to the turn that requested it.
export function turnAccess({ db, directory, available, streamOf, storeFor, residentFor, notify, inputs, extraction, onChange }) {
  const turns = new Set(), requests = new Set()
  const recentUsers = db.prepare(`SELECT m.text FROM message m
    JOIN turn t ON t.id=m.turnId AND t.threadId=m.threadId
    WHERE m.threadId=? AND m.turnId<>? AND m.role='user' AND m.status='completed'
      AND t.status<>'cancelled'
    ORDER BY m.seq DESC LIMIT ?`)
  function beginTurn({ threadId, turnId, signal: caller }) {
    const project = available(threadId)
    if (!project || caller.aborted) return
    const turn = { stream: streamOf(threadId), controller: new AbortController() }
    const signal = AbortSignal.any([caller, turn.controller.signal])
    const valid = store => {
      const { stream } = turn
      if (signal.aborted || available(threadId)?.projectId !== project.projectId || streamOf(threadId) !== stream) return false
      if (!store || store.ownerId === stream) return true
      const target = db.prepare('SELECT threadId FROM episodeStream WHERE id=?').get(store.ownerId)
      return !!target?.threadId && available(target.threadId)?.projectId === project.projectId
    }
    const residentStore = residentFor(project.projectId)
    const handled = new Set()
    const seenTexts = new Set()
    const turnTexts = []
    let execute
    function ensureStream() {
      return turn.stream ??= inputs.ensureStream(threadId)
    }
    function input(row) {
      if (!valid()) return
      const text = row ? ownerText(row.text) : ''
      if (text && !seenTexts.has(row.id)) {
        seenTexts.add(row.id)
        turnTexts.push(text)
      }
      // A turn without a quote can still query. Attachments don't replace a usable quote.
      if (!text && execute) return
      const stream = text && ensureStream()
      execute = createEpisodeTurn({
        residentStore, onResidentChange: () => notify(project.projectId),
        signal, text, enabled: valid, sourceRole: 'user',
        sourceId: text && sourceKey({ sessionId: threadId, epoch: stream }, row),
        current: () => storeFor(stream),
        previous: (quote, role) => inputs.previous(threadId, stream, turnId, row.id, handled, quote, role),
        async lookup(args) {
          const rows = await searchWorkEpisodes(directory, args, project.projectId)
          return rows.map(({ ownerId, generation, ...record }) => EPISODES.residentZones.includes(record.zone)
            ? { record, resident: true } : { record, generation, store: storeFor(ownerId) })
        },
        markHandled: () => handled.add(row.id),
        onChange,
      })
    }
    // A turn can receive its first user message later via a steering receipt.
    const first = db.prepare("SELECT id,text FROM message WHERE turnId=? AND threadId=? AND role='user' ORDER BY seq LIMIT 1").get(turnId, threadId)
    input(first)
    function command(name, args) {
      if (!execute || !valid()) return disabled()
      const request = execute(name, args).catch(error => {
        if (turn.controller.signal.aborted) return disabled()
        throw error
      })
      requests.add(request)
      return request.finally(() => requests.delete(request))
    }
    turns.add(turn)
    return {
      input,
      command,
      resident() {
        if (!valid()) return
        const doc = residentStore.read()
        const priorTexts = []
        for (const row of recentUsers.all(threadId, turnId, EPISODES.maxTopicHistoryMessages * 2)) {
          const text = ownerText(row.text)
          if (!text || isNativeCommand(text)) continue
          priorTexts.push(text)
          if (priorTexts.length >= EPISODES.maxTopicHistoryMessages) break
        }
        priorTexts.reverse()
        const activeTopics = resolveSessionWorkTopics(doc, priorTexts, turnTexts, {
          maxActive: EPISODES.maxWorkTopics,
          maxFollowUpChars: EPISODES.maxTopicFollowUpChars,
          maxBridgeChars: EPISODES.maxTopicBridgeChars,
        })
        return formatResidentMemory(doc, EPISODES.maxResidentChars, { activeTopics })
      },
      end(completed, replyIds = []) {
        const allowed = valid()
        turns.delete(turn)
        turn.controller.abort()
        if (!allowed) return
        if (completed && (turn.stream || replyIds.length)) inputs.enqueue(ensureStream(), turnId, handled, replyIds)
        if (turn.compaction) extraction.compact({ ...turn.compaction, exclude: turnId })
      },
    }
  }

  function onCompaction(input) {
    // Let the current turn finish any explicit save/skip before reading prior inputs.
    const stream = streamOf(input.threadId)
    if (!stream) return
    for (const turn of turns) if (turn.stream === stream) {
      turn.compaction = input
      return
    }
    extraction.compact(input)
  }
  function revoke(stream) {
    for (const turn of turns) if (stream === undefined || turn.stream === stream) {
      turn.controller.abort()
      turns.delete(turn)
    }
  }
  return { beginTurn, onCompaction, revoke, idle: () => Promise.allSettled([...requests]) }
}
