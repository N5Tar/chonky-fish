import { DESKTOP } from '../../../../core/contracts/spec.js'
import { buildWorkTool } from './build-work-tools.mjs'

export function buildWorkWait(directory, options = {}) {
  const { setupTimeoutMs, terminateMs, background: bg } = DESKTOP.work
  return buildWorkTool(directory, DESKTOP.files.workWait, './wait-cli.js', {
    __WAIT_TIMEOUT__: String(setupTimeoutMs),
    __TERMINATE_MS__: String(terminateMs),
    __CHUNK__: String(bg.maxFrameBytes / 8),
    __POST_EXIT_DRAIN_MS__: String(options.postExitDrainMs ?? bg.postExitDrainMs),
    __HEARTBEAT_MS__: String(options.heartbeatIntervalMs ?? bg.heartbeatIntervalMs),
  })
}
