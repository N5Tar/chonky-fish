import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { scheduleError, ERROR_CODES } from '../../core/modules/schedule/schema.ts'
import type { ErrorCode } from '../../core/modules/schedule/types.ts'

const policy = DESKTOP.scheduledTasks
const WORK_OPS: ReadonlySet<string> = new Set(policy.workOps)
const PASSTHROUGH_CODES: ReadonlySet<ErrorCode> = new Set([
  ERROR_CODES.VALIDATION,
  ERROR_CODES.INVALID_TARGET,
  ERROR_CODES.DISABLED,
])

export interface ScheduledWorkGrant {
  readonly id: string
  readonly version: string
  readonly requires: readonly string[]
  readonly permissions: readonly string[]
}

export interface ScheduledWorkRequest {
  readonly type: 'scheduledWork'
  readonly requestId: string
  readonly op: string
  readonly args: unknown
}

export interface ScheduledWorkReply {
  readonly type?: string
  readonly requestId?: string
  readonly ok?: boolean
  readonly code?: string
  readonly data?: unknown
}

// 两个宿主用相同登记核验原插件授权。没有额外的工作台页面命令。
export const scheduleGrant: ScheduledWorkGrant = {
  id: 'companion.schedule',
  version: '1.0.0',
  requires: [],
  permissions: ['routes', 'tools', 'chat.deliver', 'timer'],
}
export const managerGrant: ScheduledWorkGrant = {
  id: policy.pluginId,
  version: '1.0.0',
  requires: [scheduleGrant.id],
  permissions: ['schedule.manage'],
}

function isPassthroughCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && PASSTHROUGH_CODES.has(value as ErrorCode)
}

export function createScheduledWorkBridge(send: (frame: ScheduledWorkRequest) => void) {
  const pending = new Map<string, (reply?: ScheduledWorkReply) => void>()
  let closed = false
  return {
    call(op: string, args: unknown): Promise<unknown> {
      if (closed || !WORK_OPS.has(op)) return Promise.reject(scheduleError(ERROR_CODES.DISABLED))
      const frame: ScheduledWorkRequest = { type: 'scheduledWork', requestId: randomUUID(), op, args }
      if (Buffer.byteLength(JSON.stringify(frame)) > policy.requestBytes) {
        return Promise.reject(scheduleError(ERROR_CODES.VALIDATION))
      }
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => finish(), policy.workTimeoutMs)
        function finish(reply?: ScheduledWorkReply): void {
          pending.delete(frame.requestId)
          clearTimeout(timeout)
          if (reply?.ok === true && reply.data) return resolve(reply.data)
          const code: ErrorCode = isPassthroughCode(reply?.code) ? reply.code : ERROR_CODES.WORK_UNAVAILABLE
          reject(scheduleError(code, code === ERROR_CODES.INVALID_TARGET ? '工作目标失效，请重新选择' : '工作台未授权或暂不可用'))
        }
        pending.set(frame.requestId, finish)
        try { send(frame) } catch { finish() }
      })
    },
    receive(reply: ScheduledWorkReply | null | undefined): void {
      if (reply?.type === 'scheduledWorkResult' && typeof reply.requestId === 'string') {
        pending.get(reply.requestId)?.(reply)
      }
    },
    close(): void {
      closed = true
      for (const finish of pending.values()) finish()
    },
  }
}
