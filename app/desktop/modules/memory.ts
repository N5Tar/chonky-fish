import { subscribeEpisodeEvents } from '../../shared/adapters/memory/episode-events.ts'
import type { EpisodeEventSubscription, EpisodeRuntimeEventSource } from '../../shared/adapters/memory/episode-events.ts'
import type { EpisodeMemoryService } from './episode-memory.ts'

export interface MemoryModuleOptions {
  readonly resources: { getConfig(): { readonly memory?: { readonly enabled?: boolean } } }
  readonly ready?: Promise<unknown>
  readonly logger?: { warn?(...args: unknown[]): void }
  readonly episodeMemory?: EpisodeMemoryService
  readonly createEpisodes?: () => EpisodeMemoryService | undefined
}

export interface MemoryModuleHandle {
  readonly episodes?: EpisodeMemoryService & { readonly signal: AbortSignal }
  pause?(): void
  whenIdle?(): Promise<void>
  close(): Promise<void>
}

export interface MemoryRuntimeSource extends EpisodeRuntimeEventSource {
  isRunning?(): boolean
}

export async function install(
  runtime: MemoryRuntimeSource,
  { resources, ready, logger, episodeMemory, createEpisodes }: MemoryModuleOptions,
): Promise<MemoryModuleHandle> {
  const inactive: MemoryModuleHandle = { close: async () => {} }
  await ready
  let episodes: EpisodeMemoryService | undefined
  try { episodes = episodeMemory ?? createEpisodes?.() }
  catch { logger?.warn?.('[desktop/memory] 主人资料不可用，本次不启用经历记忆') }
  if (!episodes) return inactive
  let closed = false
  let maintaining: Promise<unknown> | undefined
  const enabled = () => !closed && resources.getConfig().memory?.enabled === true
  const listener: EpisodeEventSubscription = subscribeEpisodeEvents(runtime, {
    store: episodes.store, extract: episodes.extract,
    enabled: () => enabled() && episodes.enabled(),
    onError: code => logger?.warn?.('[desktop/memory]', code),
  })
  const service = {
    ...episodes,
    get signal() { return listener.signal },
  }
  // Recover interrupted changes on startup without a model request.
  const maintenance = setImmediate(() => {
    if (enabled() && !runtime.isRunning?.()) {
      maintaining = episodes.maintain?.().catch(() => logger?.warn?.('[desktop/memory] EPISODE_MAINTENANCE_FAILED'))
    }
  })
  return {
    get episodes() { return enabled() ? service : undefined },
    pause: listener.cancel, whenIdle: listener.idle,
    async close() {
      closed = true
      clearImmediate(maintenance)
      listener.close()
      await Promise.all([maintaining, listener.idle()])
    },
  }
}
