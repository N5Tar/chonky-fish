import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.ts'
import { formatResidentMemory } from '../../../../core/modules/memory/algorithms/resident-format.ts'
import type { ResidentZone } from '../../../../core/modules/memory/types.ts'
import { clearWorkResidents, createResidentStore, projectResidentId } from '../../../shared/storage/memory/resident.ts'
import type { ResidentStore } from '../../../shared/storage/memory/resident.ts'
import { episodeClient } from '../../../shared/storage/memory/episode-client.ts'
import type { EpisodeClient } from '../../../shared/storage/memory/episode-client.ts'
import type { EpisodeEventSnapshot } from '../../../shared/adapters/memory/episode-events.ts'
import { episodePaths } from '../../../shared/resources/episodes.ts'
import { WorkError } from '../database.ts'
import { createAnalysisScheduler } from '../analysis/scheduler.ts'
import type { AnalysisScheduler } from '../analysis/scheduler.ts'
import { residentItemCount } from './algorithms/memory-page.ts'
import type { MemoryDisplayItem } from './algorithms/memory-page.ts'
import { memoryWorkspace } from './workspace.ts'
import type { MemoryWorkspace, RolePreferenceInput } from './workspace.ts'
import { extraction } from './extraction.ts'
import type { ExtractionStorageError, TextGenerationPort } from './extraction.ts'
import { importHistory } from './history.ts'
import { pendingInputs } from './pending-inputs.ts'
import { turnAccess } from './turn-access.ts'
import { listWorkEpisodes, workSources } from './companion-read.ts'

export interface MemoryStatus {
  readonly enabled: boolean
  readonly useMemories: boolean
  readonly hasPending: boolean
  readonly pendingCount: number
  readonly historyCount: number
  readonly running: boolean
  readonly failureReason: string
  readonly storageError?: ExtractionStorageError
  readonly lastError: '' | 'cleanup' | 'extraction'
  readonly count: number
}

export interface MemoryListResponse {
  readonly items: MemoryDisplayItem[]
  readonly nextOffset: number | null
}

export type MemoryHandleInput =
  | { readonly action: 'status' }
  | { readonly action: 'list'; readonly offset?: number }
  | { readonly action: 'importHistory' }
  | { readonly action: 'setSettings'; readonly useMemories: boolean }
  | { readonly action: 'reset' }

export interface CreateMemoriesOptions {
  readonly db: DatabaseSync
  readonly transaction: <T>(action: () => T) => T
  readonly directory: string
  readonly textGeneration?: TextGenerationPort | null
  readonly enabled: () => boolean
  readonly push?: () => void
  readonly backgroundWaiting?: (threadId: string) => boolean
  readonly analysisScheduler?: AnalysisScheduler
}

export interface ProjectContextMetric {
  readonly projectId: string
  readonly residentChars: number
  readonly budgetChars: number
  readonly truncated: boolean
  readonly zones: Record<'episodes', { readonly count: number }> & Record<ResidentZone, { readonly count: number; readonly chars: number }>
}

function fail(message: string): never {
  throw new WorkError(message)
}

export function createMemories({ db, transaction, directory, textGeneration, enabled, push, backgroundWaiting, analysisScheduler }: CreateMemoriesOptions) {
  const paths = { home: join(directory, DESKTOP.files.workDirectory) }
  const stores = new Map<string, EpisodeClient>()
  let closed = false, cleanupFailed = false, residentCleanupFailed = false
  let cleanup: Promise<void> = Promise.resolve()
  const residentCounts = new Map<string, number>()
  const notify = (projectId?: string): void => {
    if (projectId) residentCounts.delete(projectId)
    if (!closed) push?.()
  }
  const active = (): boolean => !closed && enabled() && !!db.prepare('SELECT useMemories FROM settings').get()?.useMemories
  const available = (threadId: string): { readonly projectId: string } | false => {
    if (!active()) return false
    const row = db.prepare('SELECT projectId FROM thread WHERE id=?').get(threadId)
    return typeof row?.projectId === 'string' ? { projectId: row.projectId } : false
  }
  const streamOf = (threadId: string): string | undefined => {
    const id = db.prepare('SELECT id FROM episodeStream WHERE threadId=?').get(threadId)?.id
    return typeof id === 'string' ? id : undefined
  }
  const inputs = pendingInputs(db)
  const sharedScheduler = analysisScheduler ?? createAnalysisScheduler({ db, backgroundWaiting })
  function recordCount(id: string, result: EpisodeEventSnapshot): void {
    if (!closed) transaction(() => count(id, result))
  }
  const jobs = extraction({ db, analysisScheduler: sharedScheduler, transaction, textGeneration, inputs, active, available,
    streamOf, storeFor, residentFor, count, recordCount, notify })
  const access = turnAccess({
    db, directory, available, streamOf, storeFor, residentFor, notify, inputs, extraction: jobs,
    onChange(store, result) {
      if (store.ownerId) recordCount(store.ownerId, result)
      notify()
    },
  })
  function pause(): void {
    access.revoke()
    jobs.pause()
  }
  function storeFor(id: string): EpisodeClient {
    let client = stores.get(id)
    if (!client) {
      client = episodeClient(paths, id, { work: true })
      stores.set(id, client)
    }
    return client
  }
  function residentFor(projectId: string): ResidentStore {
    return createResidentStore({ paths, work: true }, projectResidentId(projectId), active)
  }
  function projectContextMetrics(): ProjectContextMetric[] {
    const read = active()
    return db.prepare(`SELECT p.id, coalesce(sum(s.count),0) AS episodes FROM project p
      LEFT JOIN thread t ON t.projectId=p.id
      LEFT JOIN episodeStream s ON s.threadId=t.id GROUP BY p.id`).all().map(row => {
      const projectId = String(row.id)
      const episodes = Number(row.episodes ?? 0)
      const doc = read ? residentFor(projectId).read() : null
      const { chars, budgetChars, truncated, zones } = formatResidentMemory(doc, EPISODES.maxResidentChars)
      return {
        projectId, residentChars: chars, budgetChars, truncated,
        zones: {
          episodes: { count: enabled() ? episodes : 0 },
          preferences: { count: zones.preferences.totalCount, chars: zones.preferences.chars },
          pitfalls: { count: zones.pitfalls.totalCount, chars: zones.pitfalls.chars },
          workflows: { count: zones.workflows.totalCount, chars: zones.workflows.chars },
        },
      }
    })
  }
  function residentCount(): number {
    const read = active()
    let total = 0
    for (const row of db.prepare('SELECT id FROM project').all()) {
      const id = String(row.id)
      if (read && !residentCounts.has(id)) {
        const doc = residentFor(id).read()
        residentCounts.set(id, residentItemCount(doc))
      }
      total += residentCounts.get(id) ?? 0
    }
    return total
  }
  function count(id: string, result: EpisodeEventSnapshot): void {
    if (!closed) db.prepare('UPDATE episodeStream SET count=? WHERE id=? AND threadId IS NOT NULL').run(result.records?.length ?? 0, id)
  }

  // Deleting a thread sets its foreign key to NULL. Resetting memory does the
  // same explicitly, so startup can resume an interrupted cleanup.
  function cleanupDetached(): Promise<void> {
    const ids = db.prepare('SELECT id FROM episodeStream WHERE threadId IS NULL').all().map(row => String(row.id))
    if (!ids.length) return cleanup
    const settling: Promise<unknown>[] = [access.idle()]
    for (const id of ids) {
      access.revoke(id)
      const job = jobs.detach(id)
      if (job) settling.push(job)
    }
    cleanup = cleanup.then(async () => {
      await Promise.allSettled(settling)
      let failed = false
      for (const id of ids) {
        if (!db.prepare('SELECT 1 FROM episodeStream WHERE id=? AND threadId IS NULL').get(id)) continue
        try {
          if (existsSync(episodePaths({ paths, work: true }, id).root)) await storeFor(id).clear()
          stores.delete(id)
          db.prepare('DELETE FROM episodeStream WHERE id=? AND threadId IS NULL').run(id)
        } catch { failed = true } // Leave this stream detached for retry, continue with the rest.
      }
      return failed
    }).catch(() => true).then(failed => {
      if (cleanupFailed === failed) return
      cleanupFailed = failed
      notify()
    })
    return cleanup
  }
  if (enabled()) {
    cleanupDetached()
    jobs.restore()
  }

  function status(): MemoryStatus {
    const pendingCount = enabled() ? inputs.pendingCount() : 0
    const failureReason = pendingCount ? jobs.failureReason : ''
    const historyCount = enabled() ? Number(db.prepare(`SELECT count(*) n FROM thread
      WHERE memoryHistoryThrough IS NOT NULL`).get()?.n ?? 0) : 0
    const storageError = failureReason === 'storage' ? jobs.storageError : null
    const episodeCount = enabled() ? Number(db.prepare(`SELECT coalesce(sum(s.count),0) n FROM episodeStream s
        JOIN thread t ON t.id=s.threadId JOIN project p ON p.id=t.projectId`).get()?.n ?? 0) : 0
    return { enabled: enabled(), useMemories: active(), hasPending: !!pendingCount, pendingCount, historyCount,
      running: jobs.running, failureReason, ...(storageError && { storageError }),
      lastError: cleanupFailed || residentCleanupFailed ? 'cleanup' : failureReason ? 'extraction' : '',
      count: enabled() ? residentCount() + episodeCount : 0 }
  }
  function handle(input: MemoryHandleInput): MemoryStatus | Promise<MemoryStatus | MemoryListResponse> {
    if (input.action === 'status' && Object.keys(input).length === 1) return status()
    if (closed || !enabled()) fail('工作台记忆未启用。')
    if (input.action === 'list') {
      const offset = Object.hasOwn(input, 'offset') ? input.offset : 0
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || Object.keys(input).some(key => key !== 'action' && key !== 'offset')) {
        fail('记忆设置无效。')
      }
      if (!active()) fail('工作台记忆已暂停。')
      return listWorkEpisodes(directory, offset).then(({ items, nextOffset, owners }) => {
        // Permission or stream ownership can change while the worker is reading files.
        if (!active()) fail('工作台记忆已暂停。')
        const current = new Set(workSources(db).map(row => row.id))
        for (const id of owners) if (!current.has(id)) fail('记忆已变更，请重新查看。')
        return { items, nextOffset }
      })
    }
    if (input.action === 'importHistory' && Object.keys(input).length === 1) {
      if (!active() || !textGeneration?.runPrompt) fail('请先启用工作台记忆和文本生成。')
      const requests = transaction(() => importHistory(db, inputs))
      jobs.importHistory(requests)
      return status()
    }
    if (input.action === 'setSettings' && Object.keys(input).length === 2 && typeof input.useMemories === 'boolean') {
      const wasActive = active()
      transaction(() => db.prepare('UPDATE settings SET useMemories=?').run(Number(input.useMemories)))
      if (!input.useMemories) pause()
      else if (!wasActive) {
        residentCounts.clear()
        jobs.restore()
      }
      return status()
    }
    if (input.action === 'reset' && Object.keys(input).length === 1) {
      transaction(() => {
        db.exec('UPDATE thread SET memoryHistoryThrough=NULL WHERE memoryHistoryThrough IS NOT NULL')
        db.exec('UPDATE episodeStream SET threadId=NULL')
      })
      pause()
      residentCounts.clear()
      try {
        clearWorkResidents(paths)
        residentCleanupFailed = false
      } catch { residentCleanupFailed = true }
      return cleanupDetached().then(status)
    }
    return fail('记忆设置无效。')
  }

  // Role-specific instructions are user-managed settings, independent of chat extraction.
  let handbooks: MemoryWorkspace | null | undefined
  function handbook(roleId: string): MemoryWorkspace {
    if (closed || !enabled()) fail('工作台记忆未启用。')
    if (!db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(roleId)) fail('角色已不存在。')
    const resolved = handbooks ??= memoryWorkspace(directory)
    if (!resolved) fail('工作台记忆目录不可用。')
    return resolved
  }
  async function idle(): Promise<void> {
    await Promise.allSettled([access.idle(), jobs.idle(), cleanup])
  }
  return {
    beginTurn: access.beginTurn, onCompaction: access.onCompaction, onModelChanged: jobs.modelChanged,
    onTurnStart: jobs.interrupt,
    onTurnSettled: jobs.schedule,
    discardTurn(turnId: string) { inputs.discardTurn(turnId) },
    handle, status, projectContextMetrics, cleanupDetached, idle,
    readRoleHandbook(roleId: string, projectId?: string | null) { return handbook(roleId).readRoleHandbook(roleId, projectId) },
    rememberRolePreference(input: RolePreferenceInput) { return handbook(input.roleId).rememberRolePreference(input) },
    removeRoleHandbook(roleId: string) {
      return (handbooks ?? memoryWorkspace(directory, { create: false }))?.removeRoleHandbook(roleId) ?? false
    },
    async close() {
      closed = true
      pause()
      await idle()
      jobs.close()
    },
  }
}
