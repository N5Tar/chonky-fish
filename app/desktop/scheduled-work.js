import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../core/contracts/spec.js'
import { scheduleError, ERROR_CODES } from '../../core/modules/schedule/schema.js'

const policy = DESKTOP.scheduledTasks

// 两个宿主用相同登记核验原插件授权。没有额外的工作台页面命令。
export const scheduleGrant = { id: 'companion.schedule', version: '1.0.0', requires: [],
  permissions: ['routes', 'tools', 'chat.deliver', 'timer'] }
export const managerGrant = { id: policy.pluginId, version: '1.0.0', requires: [scheduleGrant.id],
  permissions: ['schedule.manage'] }

export function createScheduledWorkBridge(send) {
  const pending = new Map()
  let closed = false
  return {
    call(op, args) {
      if (closed || !policy.workOps.includes(op)) return Promise.reject(scheduleError(ERROR_CODES.DISABLED))
      const frame = { type: 'scheduledWork', requestId: randomUUID(), op, args }
      if (Buffer.byteLength(JSON.stringify(frame)) > policy.requestBytes) return Promise.reject(scheduleError(ERROR_CODES.VALIDATION))
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => finish(), policy.workTimeoutMs)
        function finish(reply) {
          pending.delete(frame.requestId)
          clearTimeout(timeout)
          if (reply?.ok === true && reply.data) return resolve(reply.data)
          const code = ['VALIDATION', 'INVALID_TARGET', 'DISABLED'].includes(reply?.code) ? reply.code : 'WORK_UNAVAILABLE'
          reject(scheduleError(code, code === 'INVALID_TARGET' ? '工作目标失效，请重新选择' : '工作台未授权或暂不可用'))
        }
        pending.set(frame.requestId, finish)
        try { send(frame) } catch { finish() }
      })
    },
    receive(reply) {
      if (reply?.type === 'scheduledWorkResult') pending.get(reply.requestId)?.(reply)
    },
    close() {
      closed = true
      for (const finish of pending.values()) finish()
    },
  }
}
