import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createScheduleRepository } from '../../../storage/schedule/repository.ts'
import { createScheduleService, emptyScheduleDoc, SCHEDULE_LIMITS } from '../../../../../core/modules/schedule/index.ts'
import { createScheduleHost } from '../host.ts'
import { handleScheduleRequest } from '../http.ts'
import { installSchedule } from '../index.ts'
import { createResources } from '../../../resources/index.ts'

const daily = { title: '提醒', prompt: '喝水', recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai' }
const first = '2026-12-25T01:00:00.000Z'
const third = '2026-12-27T01:00:00.000Z'
const next = '2026-12-28T01:00:00.000Z'
const catchUp = 'catchup_latest'

// 每次打开都重建仓库、服务和宿主，仅保留隔离目录中的实际文件。
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fish-schedule-recovery-'))
  const path = join(dir, 'schedule.json')
  let time = Date.parse(first) - 1000
  const now = () => time
  const calls = []
  const timers = new Set()
  let host
  t.after(async () => {
    await host?.close()
    assert.equal(timers.size, 0)
    await rm(dir, { recursive: true, force: true })
  })
  async function open({ send = () => ({ ok: true }), wrap = repo => repo, notice, getTarget } = {}) {
    await host?.close()
    assert.equal(timers.size, 0)
    const repository = createScheduleRepository({ path })
    const service = createScheduleService({ now, repository: wrap(repository), trackRuns: !!getTarget })
    host = createScheduleHost({
      now, service, getTarget,
      setTimeoutFn(fn, ms) {
        const timer = { fn, ms }
        timers.add(timer)
        return timer
      },
      clearTimeoutFn(timer) { timers.delete(timer) },
      ...(notice ?? { dispatch: attempt => { calls.push(attempt); return send(attempt) } }),
    })
    return { repository, service, host }
  }
  return {
    path, dir, calls, open,
    at(iso, delay = 0) { time = Date.parse(iso) + delay },
    async wake() {
      assert.equal(timers.size, 1)
      const [timer] = timers
      timers.delete(timer)
      await timer.fn()
    },
  }
}

for (const boot of [true, false]) {
  test((boot ? '启动' : '休眠唤醒') + '连续错过三天，跳过或仅补最近一次', async t => {
    const f = await fixture(t)
    let { host, service } = await f.open()
    const skip = (await service.create(daily)).item
    assert.equal(skip.misfirePolicy, 'skip')
    const catchItem = (await service.create({ ...daily, misfirePolicy: catchUp })).item
    if (!boot) await host.start()
    f.at(third, 3600_000)
    if (boot) {
      ;({ host, service } = await f.open())
      await host.start()
    } else await f.wake()
    assert.equal(f.calls.length, 1)
    const [attempt] = f.calls
    assert.equal(attempt.item.id, catchItem.id)
    assert.equal(attempt.scheduledAt, third)
    assert.equal(attempt.trigger, catchUp)
    const doc = await service.load()
    assert.deepEqual(doc.items.map(i => i.nextFireAt), [next, next])
    assert.equal(doc.fires.find(r => r.scheduleId === skip.id).outcome, boot ? 'skipped_missed_on_boot' : 'skipped_missed')
    const receipt = doc.fires.find(r => r.fireId === attempt.fireId)
    assert.equal(receipt.scheduledAt, third)
    assert.equal(receipt.catchUp, true)
    assert.equal(receipt.outcome, 'delivered')
    await host.scan()
    await (await f.open()).host.start()
    assert.equal(f.calls.length, 1)
  })
}

test('旧漏点与今天正常轮询重叠，只投今天。容差外默认跳过', async t => {
  const f = await fixture(t)
  const { host, service } = await f.open()
  await service.create(daily)
  await service.create({ ...daily, recurrence: 'once', at: '2026-12-27T00:59:59.999Z' })
  f.at(third, SCHEDULE_LIMITS.misfireGraceMs)
  await host.start()
  assert.deepEqual(f.calls.map(a => [a.scheduledAt, a.trigger]), [[third, 'scheduled']])
  assert.equal((await service.load()).items[1].enabled, false)
})

test('周日为 0，按日程时区跨夏令时；单次补跑后停用', async t => {
  const f = await fixture(t)
  f.at('2026-10-24T00:00:00Z')
  const { host, service } = await f.open()
  await service.create({ ...daily, recurrence: 'weekly', daysOfWeek: [0, 3], timezone: 'America/New_York', misfirePolicy: catchUp })
  await service.create({ ...daily, recurrence: 'once', at: '2026-10-31T09:00', misfirePolicy: catchUp })
  f.at('2026-11-02T01:00:00Z')
  await host.start()
  assert.deepEqual(f.calls.map(a => a.scheduledAt), ['2026-10-31T01:00:00.000Z', '2026-11-01T14:00:00.000Z'])
  const { items } = await service.load()
  assert.equal(items[0].nextFireAt, '2026-11-04T14:00:00.000Z')
  assert.equal(items[1].enabled, false)
  assert.equal(items[1].nextFireAt, null)
})

test('时钟回拨后重新启用，已有终态的计划时刻不会重新分配触发', async t => {
  const f = await fixture(t)
  const { service, host } = await f.open()
  await service.create(daily)
  f.at(first)
  await host.start()
  const [item] = (await service.list()).items
  f.at(first, -60_000)
  const disabled = await service.disable(item.id, item.version)
  const enabled = await service.enable(item.id, disabled.item.version)
  assert.equal(enabled.item.nextFireAt, first)
  f.at(first)
  await host.scan()
  assert.equal(f.calls.length, 1)
  assert.equal((await service.load()).items[0].nextFireAt, '2026-12-26T01:00:00.000Z')
})

test('旧工具与新接口共用原文件，排空前拒绝第二个扫描器，交接后不重投', async t => {
  const f = await fixture(t)
  const resources = createResources({ homeRoot: f.dir, env: {} })
  assert.equal(resources.paths.schedule, join(f.dir, 'companion', 'schedule.json'))
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const ready = Promise.withResolvers()
  let tool
  let now = Date.parse(first) - 1000
  const ports = {
    tools: { register(value) { tool = value; return () => {} } },
    webServer: { register(route) { assert.equal(route.path, resources.routes.schedule); return () => {} } },
  }
  const install = () => installSchedule(ports, {
    resources, ready: ready.promise, now: () => now,
    async dispatch(attempt) {
      f.calls.push(attempt)
      entered.resolve()
      await resume.promise
      return { ok: true }
    },
  })
  const firstHost = install()
  t.after(async () => { resume.resolve(); await firstHost.close() })
  assert.equal(tool.name, 'fish_schedule')
  const created = await tool.execute({ ...daily, action: 'create', misfirePolicy: catchUp })
  assert.equal(created.ok, true)
  assert.equal((await firstHost.service.list()).items[0].id, created.item.id)
  now = Date.parse(third) + 3600_000
  ready.resolve()
  await entered.promise
  assert.throws(install, /扫描器/)
  const closing = firstHost.close()
  assert.throws(install, /扫描器/)
  resume.resolve()
  await closing
  const secondHost = install()
  t.after(() => secondHost.close())
  await secondHost.host.scan()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].scheduledAt, third)
  assert.equal((await secondHost.service.load()).fires[0].outcome, 'delivered')
})

test('策略可读写，沿用版本冲突和只读 HTTP，拒绝非法值', async t => {
  const f = await fixture(t)
  const { service } = await f.open()
  const { item } = await service.create(daily)
  const patch = { id: item.id, version: item.version, misfirePolicy: catchUp }
  await assert.rejects(service.create({ ...daily, misfirePolicy: 'all' }), { code: 'VALIDATION' })
  await assert.rejects(service.update({ ...patch, misfirePolicy: null }), { code: 'VALIDATION' })
  await service.update(patch)
  await assert.rejects(service.update(patch), { code: 'VERSION_CONFLICT' })
  const response = await handleScheduleRequest({ service, method: 'GET' })
  assert.equal(response.body.items[0].misfirePolicy, catchUp)
  assert.equal(response.body.items[0].nextFireAt, item.nextFireAt)
})

test('在途标识先落盘；重叠扫描及投递后写盘失败，重启不重发', async t => {
  const f = await fixture(t)
  let fail = false
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { host, service } = await f.open({
    wrap: repo => ({ ...repo, update: fn => fail ? Promise.reject(new Error('disk')) : repo.update(fn) }),
    send: async () => {
      entered.resolve()
      await resume.promise
      fail = true
      return { ok: true }
    },
  })
  await service.create({ ...daily, misfirePolicy: catchUp })
  f.at(first)
  const scan = host.scan()
  await entered.promise
  const concurrent = host.scan()
  const inFlight = JSON.parse(await readFile(f.path, 'utf8')).items[0]
  assert.equal(inFlight.activeFireId, f.calls[0].fireId)
  assert.equal(inFlight.backoffUntil, null)
  assert.equal(await service.ensureFireId(inFlight.id), null)
  const draining = host.close()
  resume.resolve()
  await Promise.all([scan, concurrent, draining])
  const restarted = await f.open()
  await restarted.host.start()
  await restarted.host.scan()
  const doc = await restarted.service.load()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(doc.fires.map(r => [r.fireId, r.outcome]), [[inFlight.activeFireId, 'unknown']])
  assert.equal(doc.items[0].lastFiredAt, null)
  assert.equal(doc.items[0].nextFireAt, '2026-12-26T01:00:00.000Z')
  f.at(third, 120_000)
  await restarted.host.scan()
  assert.deepEqual(f.calls.map(a => a.scheduledAt), [first, third])
})

test('正常关闭发生在领取后、投递前，可证明未发送则释放，由下一宿主执行一次', async t => {
  const f = await fixture(t)
  const claimed = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { service, host } = await f.open({
    wrap: repo => ({ ...repo, async update(fn) {
      const doc = await repo.update(fn)
      if (doc.items[0]?.activeFireId) {
        claimed.resolve()
        await resume.promise
      }
      return doc
    } }),
  })
  await service.create(daily)
  f.at(first)
  const scan = host.scan()
  await claimed.promise
  const closing = host.close()
  resume.resolve()
  await Promise.all([closing, scan])
  assert.equal(f.calls.length, 0)
  const restarted = await f.open()
  await restarted.host.start()
  assert.equal(f.calls.length, 1)
  assert.deepEqual((await restarted.service.load()).fires.map(r => r.outcome), ['delivered'])
})

test('旧已投递、未知、旧 flush_failed 均不补发同一轮，不伪造最后投递时间', async t => {
  const f = await fixture(t)
  const { service, repository } = await f.open()
  const outcomes = ['delivered', 'unknown', 'flush_failed']
  for (const outcome of outcomes) await service.create({ ...daily, title: outcome, misfirePolicy: catchUp })
  await repository.update(doc => {
    for (const item of doc.items) {
      item.activeFireId = 'active-' + item.title
      doc.fires.push({ scheduleId: item.id, fireId: item.activeFireId, attemptedAt: first, outcome: item.title })
      if (item.title === 'flush_failed') {
        item.backoffUntil = first
        doc.fires.push({ scheduleId: item.id, fireId: item.activeFireId, attemptedAt: first, outcome: 'skipped_busy' })
      }
    }
    return doc
  })
  f.at(first, 600_000)
  const restarted = await f.open()
  await restarted.host.start()
  const doc = await restarted.service.load()
  assert.equal(f.calls.length, 0)
  assert.deepEqual(doc.items.map(i => i.lastFiredAt), [first, null, null])
  assert.equal(doc.fires.filter(r => r.outcome === 'delivered').length, 1)
  assert.ok(doc.items.every(i => !i.activeFireId && Date.parse(i.nextFireAt) > Date.parse(first)))
})

test('外部调用抛错或回执未知，不能当作明确未投递进行退避重试', async t => {
  const f = await fixture(t)
  const { service, host } = await f.open({ send: () => {
    if (f.calls.length === 1) throw new Error('lost receipt')
    return { ok: false, error: 'flush_failed' }
  } })
  for (let i = 0; i < 2; i++) await service.create({ ...daily, misfirePolicy: catchUp })
  f.at(first)
  await host.start()
  f.at(first, 120_000)
  const restarted = await f.open()
  await restarted.host.start()
  assert.deepEqual((await restarted.service.load()).fires.map(r => r.outcome), ['unknown', 'unknown'])
  assert.equal(f.calls.length, 2)
})

function legacyDoc() {
  const old = {
    ...daily, id: 'legacy', version: 9, delivery: 'session', enabled: true, nextFireAt: first,
    lastFiredAt: null, createdAt: '2026-12-24T01:00:00.000Z', updatedAt: first,
    activeFireId: 'retry', backoffStep: 1, backoffOriginAt: first, backoffUntil: '2026-12-25T01:01:00.000Z',
  }
  return {
    ...emptyScheduleDoc(),
    items: [old, {
      ...old, id: 'sunday', enabled: false, recurrence: 'weekly', daysOfWeek: [0, 6],
      timezone: 'Pacific/Auckland', nextFireAt: null, activeFireId: null, backoffStep: 0,
      backoffUntil: null, backoffOriginAt: null,
    }],
    fires: [
      { scheduleId: 'sunday', fireId: 'past', outcome: 'delivered', attemptedAt: old.createdAt },
      { scheduleId: 'legacy', fireId: 'retry', outcome: 'skipped_busy', attemptedAt: first },
    ],
  }
}

test('旧文件不因启动改写，保留周日、停用、时区、版本和退避，重试沿用原标识', async t => {
  const f = await fixture(t)
  const old = legacyDoc()
  const bytes = JSON.stringify(old)
  await writeFile(f.path, bytes)
  f.at(first, 10_000)
  const { host, service } = await f.open()
  await host.start()
  assert.equal(f.calls.length, 0)
  assert.equal((await service.list()).items[0].misfirePolicy, 'skip')
  assert.equal(await readFile(f.path, 'utf8'), bytes)
  const retry = await f.open()
  f.at(old.items[0].backoffUntil)
  await retry.host.start()
  assert.deepEqual(f.calls.map(a => [a.fireId, a.scheduledAt, a.trigger]), [['retry', first, 'scheduled']])
  const saved = JSON.parse(await readFile(f.path, 'utf8'))
  assert.deepEqual(saved.items[1], old.items[1])
  assert.deepEqual(saved.fires.slice(0, 2), old.fires)
  assert.equal(saved.fires[2].fireId, 'retry')
  assert.equal(saved.items[0].backoffUntil, null)
  assert.equal(saved.items[0].backoffStep, 0)
  await (await f.open()).host.start()
  assert.equal(f.calls.length, 1)
})

test('退避重试已领取但中断，旧的 busy 记录不再允许重发', async t => {
  const f = await fixture(t)
  const old = legacyDoc()
  await writeFile(f.path, JSON.stringify(old))
  f.at(old.items[0].backoffUntil)
  const { service } = await f.open()
  const claimed = await service.ensureFireId('legacy', 9)
  assert.equal(claimed.activeFireId, 'retry')
  assert.equal(claimed.backoffUntil, null)
  const restart = await f.open()
  await restart.host.start()
  assert.equal(f.calls.length, 0)
  assert.equal((await restart.service.load()).fires.at(-1).outcome, 'unknown')
})

test('无面板不猜会话，补跑进入安全退避后恢复仍只补一次', async t => {
  const f = await fixture(t)
  let session = null
  const sent = []
  const notice = {
    getActiveSessionId: () => session,
    deliver: async (id, text, { source }) => {
      sent.push([id, text, source])
      return { ok: true }
    },
  }
  const { host, service } = await f.open({ notice })
  await service.create({ ...daily, misfirePolicy: catchUp })
  f.at(third, 3600_000)
  await host.start()
  assert.equal(sent.length, 0)
  const [retry] = (await service.load()).items
  assert.ok(retry.backoffUntil)
  assert.equal(retry.nextFireAt, third)
  session = 'active'
  f.at(retry.backoffUntil)
  const restart = await f.open({ notice })
  await restart.host.start()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], session)
  assert.equal(sent[0][2].fireId, retry.activeFireId)
  assert.equal(sent[0][2].kind, 'chonkyfish-schedule')
  const doc = await restart.service.load()
  assert.deepEqual(doc.fires.map(r => [r.outcome, r.catchUp]), [['skipped_no_session', true], ['delivered', true]])
  assert.equal(doc.items[0].nextFireAt, next)
})

test('空白、乱码、截断、未知版本和损坏记录不投递、不覆盖、不产生旁路文件', async t => {
  const f = await fixture(t)
  for (const bad of [
    '', '  \n', Buffer.from([0xff]), '{"items":',
    JSON.stringify({ ...legacyDoc(), schemaVersion: 999 }),
    JSON.stringify({ ...legacyDoc(), items: [{ ...legacyDoc().items[0], nextFireAt: 'oops' }] }),
    JSON.stringify({ ...legacyDoc(), fires: [{ outcome: 'delivered' }] }),
  ]) {
    await writeFile(f.path, bad)
    const { service, host, repository } = await f.open()
    await host.start()
    assert.equal(repository.isCorrupt(), true)
    await assert.rejects(service.create(daily))
    await assert.rejects(service.delete('legacy'))
    await assert.rejects(repository.update(() => emptyScheduleDoc()))
    assert.deepEqual(await readFile(f.path), Buffer.from(bad))
    assert.deepEqual(await readdir(f.dir), ['schedule.json'])
  }
  assert.equal(f.calls.length, 0)
})

const getTarget = () => ({ sessionId: 'panel', epoch: 'current', busy: false })

for (const stage of ['queued', 'dispatching', 'running']) {
  test('单次执行在 ' + stage + ' 中断，重开只领取尚未派发的队列项', async t => {
    const f = await fixture(t)
    const completion = Promise.withResolvers()
    const options = { getTarget, send: () => ({
      ok: true, ...getTarget(), messageId: 'turn-1', delivery: 'accepted', done: completion.promise,
    }) }
    const { service, host } = await f.open(options)
    const { item } = await service.create({ ...daily, recurrence: 'once', at: first })
    f.at(first)
    if (stage === 'running') await host.start()
    else {
      await service.prepareScan()
      await service.ensureFireId(item.id, item.version, getTarget)
      if (stage === 'dispatching') await service.runs.claim((await service.load()).runs[0].id, getTarget)
    }
    const [before] = (await service.load()).runs
    assert.equal(before.status, stage)
    const reopened = await f.open(options)
    await reopened.host.start()
    const [after] = (await reopened.service.load()).runs
    assert.equal(after.id, before.id)
    if (stage === 'queued') {
      assert.equal(after.status, 'running')
      assert.equal(after.delivery, 'accepted')
      assert.equal(f.calls[0].fireId, before.id)
    } else {
      assert.equal(after.status, 'unknown')
      assert.equal(after.reason, 'interrupted')
      assert.equal(after.messageId, stage === 'running' ? 'turn-1' : null)
    }
    assert.equal((await reopened.service.load()).items[0].enabled, false)
    await reopened.host.close()
    completion.resolve({ ok: true })
    const last = await f.open(options)
    await last.host.start()
    assert.equal(f.calls.length, stage === 'dispatching' ? 0 : 1)
    assert.deepEqual((await last.service.load()).runs.map(r => r.status), ['unknown'])
  })
}

test('回执缺失、目标错误、缺少 done 或终态拒绝都不推断成功或重复投递', async t => {
  const f = await fixture(t)
  const replies = [null, { epoch: 'other' }, {}, { done: Promise.resolve(null) }, { rejected: true }]
  const { service, host } = await f.open({ getTarget, send() {
    const next = replies.shift()
    if (!next) throw new Error('lost')
    return { ok: true, ...getTarget(), messageId: 'id', ...next,
      done: next.rejected ? Promise.reject(new Error('lost')) : next.done }
  } })
  for (let i = 0; i < 5; i++) await service.create(daily)
  f.at(first)
  await host.start()
  for (let i = 0; i < 50; i++) {
    const { runs } = await service.load()
    if (runs.every(run => run.status === 'unknown')) break
    await new Promise(resolve => setImmediate(resolve))
  }
  const { runs } = await service.load()
  assert.deepEqual(runs.map(run => run.reason), ['lost_receipt', 'invalid_receipt', 'missing_result', 'missing_result', 'lost_result'])
  assert.ok(runs.every(run => run.status === 'unknown'))
  await (await f.open({ getTarget })).host.start()
  assert.equal(f.calls.length, 5)
})
