import type { DatabaseSync } from 'node:sqlite'
import { EPISODES } from '../../../../core/contracts/spec.ts'
import { formatResidentMemory } from '../../../../core/modules/memory/algorithms/resident-format.ts'
import { resolveSessionWorkTopics } from '../../../../core/modules/memory/algorithms/work-topics.ts'
import type { ResidentFormatResult, ResidentZone } from '../../../../core/modules/memory/types.ts'
import { sourceKey } from '../../../shared/adapters/memory/episode-events.ts'
import type { EpisodeClient } from '../../../shared/storage/memory/episode-client.ts'
import type { EpisodeStoreResult } from '../../../shared/storage/memory/episodes.ts'
import type { ResidentStore } from '../../../shared/storage/memory/resident.ts'
import { createEpisodeTurn } from '../../modules/episode-memory.ts'
import type { EpisodeTurnExecutor, EpisodeTurnStore } from '../../modules/episode-memory.ts'
import { isNativeCommand } from '../algorithms/composer.ts'
import { searchWorkEpisodes } from './companion-read.ts'
import type { ExtractionController } from './extraction.ts'
import { ownerText } from './pending-inputs.ts'
import type { PendingInputs } from './pending-inputs.ts'

export interface TurnMessageInput {
  readonly id: string
  readonly text: string
}

export interface CompactionInput {
  readonly threadId: string
  readonly exclude?: string
}

export interface TurnMemorySession {
  input(row?: TurnMessageInput | null): void
  command(name: string, args: Record<string, unknown>): Promise<unknown> | { ok: false; error: 'EPISODE_DISABLED' }
  resident(): ResidentFormatResult | undefined
  end(completed: boolean, replyIds?: readonly string[]): void
}

export interface TurnAccessOptions {
  readonly db: DatabaseSync
  readonly directory: string
  readonly available: (threadId: string) => { readonly projectId: string } | false | undefined
  readonly streamOf: (threadId: string) => string | undefined
  readonly storeFor: (stream: string) => EpisodeClient
  readonly residentFor: (projectId: string) => ResidentStore
  readonly notify: (projectId?: string) => void
  readonly inputs: PendingInputs
  readonly extraction: Pick<ExtractionController, 'compact'>
  readonly onChange: (store: EpisodeTurnStore, result: EpisodeStoreResult<unknown>) => void
}

interface ActiveTurn {
  stream: string | undefined
  readonly controller: AbortController
  compaction?: CompactionInput
}

const disabled = (): { ok: false; error: 'EPISODE_DISABLED' } => ({ ok: false, error: 'EPISODE_DISABLED' })
const isResidentZone = (zone: string): zone is ResidentZone => (EPISODES.residentZones as readonly string[]).includes(zone)

// A command writing another stream still belongs to the turn that requested it.
export function turnAccess({ db, directory, available, streamOf, storeFor, residentFor, notify, inputs, extraction, onChange }: TurnAccessOptions) {
  const turns = new Set<ActiveTurn>(), requests = new Set<Promise<unknown>>()
  const recentUsers = db.prepare(`SELECT m.text FROM message m
    JOIN turn t ON t.id=m.turnId AND t.threadId=m.threadId
    WHERE m.threadId=? AND m.turnId<>? AND m.role='user' AND m.status='completed'
      AND t.status<>'cancelled'
    ORDER BY m.seq DESC LIMIT ?`)
  function beginTurn({ threadId, turnId, signal: caller }: { readonly threadId: string; readonly turnId: string; readonly signal: AbortSignal }): TurnMemorySession | undefined {
    const project = available(threadId)
    if (!project || caller.aborted) return
    const { projectId } = project
    const turn: ActiveTurn = { stream: streamOf(threadId), controller: new AbortController() }
    const signal = AbortSignal.any([caller, turn.controller.signal])
    const valid = (store?: EpisodeTurnStore): boolean => {
      const { stream } = turn
      const currentProject = available(threadId)
      if (signal.aborted || !currentProject || currentProject.projectId !== projectId || streamOf(threadId) !== stream) return false
      if (!store || store.ownerId === stream) return true
      if (!store.ownerId) return false
      const target = db.prepare('SELECT threadId FROM episodeStream WHERE id=?').get(store.ownerId)
      const targetProject = typeof target?.threadId === 'string' ? available(target.threadId) : undefined
      return !!targetProject && targetProject.projectId === projectId
    }
    const residentStore = residentFor(projectId)
    const handled = new Set<string>()
    const seenTexts = new Set<string>()
    const turnTexts: string[] = []
    let execute: EpisodeTurnExecutor | undefined
    function ensureStream(): string {
      return turn.stream ??= inputs.ensureStream(threadId)
    }
    function input(row?: TurnMessageInput | null): void {
      if (!valid()) return
      const text = row ? ownerText(row.text) : ''
      if (row && text && !seenTexts.has(row.id)) {
        seenTexts.add(row.id)
        turnTexts.push(text)
      }
      // A turn without a quote can still query. Attachments don't replace a usable quote.
      if (!text && execute) return
      const stream = text && row ? ensureStream() : ''
      execute = createEpisodeTurn({
        residentStore, onResidentChange: () => notify(projectId),
        signal, text, enabled: valid, sourceRole: 'user',
        sourceId: text && row ? sourceKey({ sessionId: threadId, epoch: stream }, row) : '',
        current: () => storeFor(stream),
        previous: (quote, role) => row ? inputs.previous(threadId, stream, turnId, row.id, handled, quote, role) : undefined,
        async lookup(args) {
          const rows = await searchWorkEpisodes(directory, args, projectId)
          return rows.map(({ ownerId, generation, ...record }) => isResidentZone(record.zone)
            ? { record, resident: true } : { record, generation, store: storeFor(ownerId) })
        },
        markHandled: () => { if (row) handled.add(row.id) },
        onChange,
      })
    }
    // A turn can receive its first user message later via a steering receipt.
    const rawFirst = db.prepare("SELECT id,text FROM message WHERE turnId=? AND threadId=? AND role='user' ORDER BY seq LIMIT 1").get(turnId, threadId)
    const first = rawFirst && typeof rawFirst.id === 'string' && typeof rawFirst.text === 'string'
      ? { id: rawFirst.id, text: rawFirst.text } : undefined
    input(first)
    function command(name: string, args: Record<string, unknown>) {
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
        const priorTexts: string[] = []
        for (const row of recentUsers.all(threadId, turnId, EPISODES.maxTopicHistoryMessages * 2)) {
          const text = ownerText(String(row.text))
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

  function onCompaction(input: CompactionInput): void {
    // Let the current turn finish any explicit save/skip before reading prior inputs.
    const stream = streamOf(input.threadId)
    if (!stream) return
    for (const turn of turns) if (turn.stream === stream) {
      turn.compaction = input
      return
    }
    extraction.compact(input)
  }
  function revoke(stream?: string): void {
    for (const turn of turns) if (stream === undefined || turn.stream === stream) {
      turn.controller.abort()
      turns.delete(turn)
    }
  }
  return { beginTurn, onCompaction, revoke, idle: () => Promise.allSettled([...requests]) }
}
