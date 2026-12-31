import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { buildWorkTool } from './build-work-tools.mjs'

export function buildWorkBrowser(directory) {
  const { browserControl, cancelTimeoutMs } = DESKTOP.work
  return buildWorkTool(directory, DESKTOP.files.workBrowser, './browser-cli.ts', {
    __BROWSER_TIMEOUT__: String(browserControl.timeoutMs + cancelTimeoutMs),
    __BROWSER_LIMIT__: String(browserControl.maxBytes),
  })
}
