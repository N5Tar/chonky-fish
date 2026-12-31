import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { ToolBridgeHandle } from './executor-types.ts'
import { openToolBridge } from './turn-tool-bridge.ts'

interface IssueBridgeTurn {
  readonly signal?: AbortSignal
  readonly readIssue: (issueId: number, cursor?: string) => unknown
}

const { files } = DESKTOP
const CONTROL_RE = /[\x00-\x1f\x7f]/
const denied = JSON.stringify({ error: '议题不可用或未获授权。' }) + '\n'

// The CLI keeps one private socket path. Only the active turn supplies a
// reader, and an open connection never carries over to a new binding.
export function issueBridge(tool: unknown): Promise<ToolBridgeHandle | undefined> {
  return openToolBridge<IssueBridgeTurn>(tool, {
    filename: files.workIssue, prefix: files.issueTempPrefix, socketName: files.issueSocket,
    variable: 'CHONKYFISH_ISSUE', rejectUnbound: true, deniedFrame: denied,
    normalizeBind: options => {
      if (options === null || typeof options !== 'object' || !('readIssue' in options) ||
          typeof options.readIssue !== 'function') return null
      const signal = 'signal' in options && options.signal && typeof options.signal === 'object' && 'aborted' in options.signal
        ? options.signal as AbortSignal : undefined
      return { signal, readIssue: options.readIssue as IssueBridgeTurn['readIssue'] }
    },
    handle(data, turn, active, reply) {
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return reply()
      const keys = Object.keys(data)
      const issueId = 'issueId' in data ? data.issueId : undefined
      const cursor = 'cursor' in data ? data.cursor : undefined
      if (typeof issueId !== 'number' || !Number.isSafeInteger(issueId) || issueId <= 0 ||
          keys.some(key => key !== 'issueId' && key !== 'cursor') ||
          (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || CONTROL_RE.test(cursor))) ||
          !turn || !active()) return reply()
      reply(turn.readIssue(issueId, cursor))
    },
  })
}
