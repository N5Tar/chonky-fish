import { DESKTOP } from '../../../core/contracts/spec.js'
import { openToolBridge } from './turn-tool-bridge.js'

const { files } = DESKTOP
const denied = JSON.stringify({ error: '议题不可用或未获授权。' }) + '\n'

// The CLI keeps one private socket path. Only the active turn supplies a
// reader, and an open connection never carries over to a new binding.
export function issueBridge(tool) {
  return openToolBridge(tool, {
    filename: files.workIssue, prefix: files.issueTempPrefix, socketName: files.issueSocket,
    variable: 'CHONKYFISH_ISSUE', rejectUnbound: true, deniedFrame: denied,
    normalizeBind: options => typeof options?.readIssue === 'function' ? options : null,
    handle(data, turn, active, reply) {
      const { issueId, cursor } = data
      if (!Number.isSafeInteger(issueId) || issueId <= 0 ||
          Object.keys(data).some(key => key !== 'issueId' && key !== 'cursor') ||
          (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || /[\x00-\x1f\x7f]/.test(cursor))) ||
          !active()) return reply()
      reply(turn.readIssue(issueId, cursor))
    },
  })
}
