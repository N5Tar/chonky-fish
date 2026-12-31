import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { buildWorkTool } from './build-work-tools.mjs'

export function buildWorkIssue(directory) {
  const { setupTimeoutMs, maxRequestBytes, maxResponseBytes } = DESKTOP.work
  return buildWorkTool(directory, DESKTOP.files.workIssue, './issue-cli.ts', {
    __ISSUE_TIMEOUT__: String(setupTimeoutMs),
    __ISSUE_REQUEST_BYTES__: String(maxRequestBytes),
    __ISSUE_RESPONSE_BYTES__: String(maxResponseBytes),
  })
}
