import { subscribeEpisodeEvents } from '../../shared/adapters/memory/episode-events.js'

export async function install(runtime, { resources, hostMode, ready, logger, episodeMemory, createEpisodes }) {
  const inactive = { close: async () => {} }
  if (hostMode?.readOnly || runtime.readOnly) return inactive
  await ready
  let episodes
  try { episodes = episodeMemory ?? createEpisodes?.() }
  catch { logger?.warn?.('[desktop/memory] 主人资料不可用，本次不启用经历记忆') }
  if (!episodes) return inactive
  let closed = false, maintaining
  const enabled = () => !closed && resources.getConfig().memory?.enabled === true
  const listener = subscribeEpisodeEvents(runtime, {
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
