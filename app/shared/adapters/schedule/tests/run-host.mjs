import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createScheduleRepository } from '../../../storage/schedule/repository.js'
import { createScheduleService } from '../../../../../core/modules/schedule/service.js'
import { createScheduleHost } from '../host.js'
import { handleScheduleRequest } from '../http.js'

const dir = await mkdtemp(join(tmpdir(), 'fish-schedule-host-'))
const path = join(dir, 'schedule.json')

let nowMs = Date.parse('2026-11-23T04:00:00.000Z')
let nextId = 0
const repository = createScheduleRepository({ path })
const service = createScheduleService({
  repository,
  now: () => nowMs,
  idFactory: () => `fixed-id-${++nextId}`,
})

await service.create({
  title: '提醒',
  prompt: '该喝水了',
  recurrence: 'once',
  at: '2099-01-01T12:00',
  timezone: 'Asia/Shanghai',
})

const http = await handleScheduleRequest({ service, method: 'GET' })
assert.equal(http.status, 200)
assert.equal(http.body.items.length, 1)
assert.equal(http.body.items[0].title, '提醒')

const forbidden = await handleScheduleRequest({ service, method: 'POST' })
assert.equal(forbidden.status, 405)

const deliveries = []
let timers = []
const host = createScheduleHost({
  service,
  now: () => nowMs,
  getActiveSessionId: () => 'fish-session',
  deliver: async (sessionId, text, options) => {
    deliveries.push({ sessionId, text, source: options?.source })
    return { ok: true, messageId: 'm1' }
  },
  setTimeoutFn: (fn, ms) => {
    const handle = { ms, fn }
    timers.push(handle)
    return handle
  },
  clearTimeoutFn: (handle) => {
    timers = timers.filter((row) => row !== handle)
  },
})

// Boot 首轮 missSkip（无过点）
await host.scan()
assert.equal(deliveries.length, 0)

// 长等待时按 30s 切片，休眠错过单次默认跳过。
{
  const dueAt = new Date(nowMs + 8 * 3600 * 1000).toISOString()
  await repository.update((doc) => {
    doc.items[0] = {
      ...doc.items[0],
      at: dueAt,
      nextFireAt: dueAt,
      enabled: true,
    }
    return doc
  })
  await host.rearm()
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 30_000, '长间隔必须切片不超过 30s')

  // 只过 30s 墙钟：未到点，继续续下一个切片而不误发
  nowMs += 30_000
  timers.shift().fn()
  await Promise.resolve()
  assert.equal(deliveries.length, 0)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 30_000)

  // 模拟电脑休眠 10 小时醒来，切片到期时核对墙钟。
  nowMs += 10 * 3600 * 1000
  await timers.shift().fn()
  assert.equal(deliveries.length, 0)
  const skipped = await service.load()
  assert.equal(skipped.items[0].enabled, false)
  assert.equal(skipped.fires[0].scheduledAt, dueAt)
  assert.equal(skipped.fires[0].outcome, 'skipped_missed')

  // 为后续测试用例恢复一条未来 once 日程
  await service.create({
    title: '提醒',
    prompt: '该喝水了',
    recurrence: 'once',
    at: '2099-01-01T12:00',
    timezone: 'Asia/Shanghai',
  })
  const createdList = await service.list()
  const latestItem = createdList.items[createdList.items.length - 1]
  await repository.update((doc) => {
    doc.items = [latestItem]
    return doc
  })
}

// 常规轮询晚一秒仍应投递。
await repository.update((doc) => {
  doc.items[0] = {
    ...doc.items[0],
    at: new Date(nowMs - 1000).toISOString(),
    nextFireAt: new Date(nowMs - 1000).toISOString(),
    enabled: true,
  }
  return doc
})

await host.scan()
assert.equal(deliveries.length, 1)
assert.equal(deliveries[0].text, '该喝水了')
assert.equal(deliveries[0].source.kind, 'chonkyfish-schedule')
assert.equal(deliveries[0].source.form, 'notice')

const after = (await service.list()).items[0]
assert.equal(after.enabled, false)
assert.equal(after.nextFireAt, null)

host.close()
await rm(dir, { recursive: true, force: true })
console.log('schedule host: ok')
