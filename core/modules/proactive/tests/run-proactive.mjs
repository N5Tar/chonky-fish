/**
 * 大肥鱼主动消息 · 核心逻辑测试（本地投递夹具）。
 *
 *   node core/modules/proactive/tests/run-proactive.mjs
 *
 * 覆盖：身份判定 / 旁白 / 会话状态落盘 / 投递 / 服务编排
 * （只投面板当前会话、显式会话覆盖、无会话时拒绝、无定时器）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FILES, HOME_DIR } from '../../../contracts/spec.js'
import { clampToActiveWindow } from '../proactive.js'
import { isFishHeader } from '../identity.js'
import { defaultNarration, NUDGE_SOURCE, timeBucket } from '../narration.js'
import { createProactiveService, createProactiveStore } from '../../../../app/shared/storage/proactive.js'
import { platform } from '../../../../app/shared/platform/index.js'
import { dateKey } from '../store.js'
import { formatProactiveNavLabel } from '../unread-label.js'

const results = []
function test(name, fn) {
  try {
    const value = fn()
    if (value && typeof value.then === 'function') {
      return value.then(
        () => results.push({ name, ok: true }),
        (error) => results.push({ name, ok: false, error }),
      )
    }
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
  return Promise.resolve()
}

/** 本地时间构造：月份从 1 开始，避免手写 monthIndex 出错。 */
function localTime(year, month, day, hour, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

test('免打扰：02:00 → 当天 08:30', () => {
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 2, 0)), localTime(2026, 10, 26, 8, 30))
  // 08:00 仍在 23:30–08:30 的免打扰内，同样推到 08:30。
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 8, 0)), localTime(2026, 10, 26, 8, 30))
})

test('免打扰：23:45 → 次日 08:30', () => {
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 23, 45)), localTime(2026, 10, 27, 8, 30))
})

test('免打扰：恰好在 quietStart 23:30 → 次日 08:30', () => {
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 23, 30)), localTime(2026, 10, 27, 8, 30))
})

test('免打扰：恰好在 quietEnd 08:30 → 原样（结束边界算活跃）', () => {
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 8, 30)), localTime(2026, 10, 26, 8, 30))
})

test('免打扰之外原样返回', () => {
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 12, 0)), localTime(2026, 10, 26, 12, 0))
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 23, 0)), localTime(2026, 10, 26, 23, 0))
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 22, 0)), localTime(2026, 10, 26, 22, 0))
})

test('quietStart === quietEnd → 视为无免打扰', () => {
  assert.equal(
    clampToActiveWindow(localTime(2026, 10, 26, 2, 0), { quietStart: '22:00', quietEnd: '22:00' }),
    localTime(2026, 10, 26, 2, 0),
  )
  assert.equal(
    clampToActiveWindow(localTime(2026, 10, 26, 2, 0), { quietStart: '08:30', quietEnd: '08:30' }),
    localTime(2026, 10, 26, 2, 0),
  )
})

test('非法 quiet 配置 / 非法 dueAt → 原样返回', () => {
  assert.equal(
    clampToActiveWindow(localTime(2026, 10, 26, 2, 0), { quietStart: '25:00', quietEnd: '08:30' }),
    localTime(2026, 10, 26, 2, 0),
  )
  assert.equal(
    clampToActiveWindow(localTime(2026, 10, 26, 2, 0), { quietStart: 'abc', quietEnd: '08:30' }),
    localTime(2026, 10, 26, 2, 0),
  )
  assert.equal(clampToActiveWindow(null), null)
  assert.equal(clampToActiveWindow('not-a-number'), 'not-a-number')
  assert.ok(Number.isNaN(clampToActiveWindow(Number.NaN)))
})

test('非跨午夜免打扰：12:00–14:00 内 13:00 → 当天 14:00，外加原地不动', () => {
  const quiet = { quietStart: '12:00', quietEnd: '14:00' }
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 13, 0), quiet), localTime(2026, 10, 26, 14, 0))
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 12, 0), quiet), localTime(2026, 10, 26, 14, 0))
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 11, 0), quiet), localTime(2026, 10, 26, 11, 0))
  assert.equal(clampToActiveWindow(localTime(2026, 10, 26, 14, 0), quiet), localTime(2026, 10, 26, 14, 0))
})

test('自定义跨午夜免打扰：00:00–06:00 内 01:00 → 当天 06:00', () => {
  assert.equal(
    clampToActiveWindow(localTime(2026, 10, 26, 1, 0), { quietStart: '00:00', quietEnd: '06:00' }),
    localTime(2026, 10, 26, 6, 0),
  )
})

const POND = '/tmp/pond'

function makeHome() {
  const root = mkdtempSync(join(tmpdir(), 'chonkyfish-proactive-'))
  const home = join(root, HOME_DIR)
  mkdirSync(home, { recursive: true })
  return {
    home,
    storePath: join(home, FILES.proactive),
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function fishHeader(overrides = {}) {
  return {
    id: 's1',
    cwd: overrides.cwd ?? POND,
    agentPreset: 'chonkyfish',
    createdAt: 1_700_000_000_000,
    delegationDepth: 0,
    ...overrides,
  }
}

function makeService({ home, storePath }, { enabled = true, now, error } = {}) {
  const calls = []
  const service = createProactiveService({
    resources: { home, paths: { proactive: storePath }, getConfig: () => ({ proactive: { enabled } }) },
    now,
    deliverer: {
      async deliver(sessionId, text) {
        calls.push({ sessionId, text })
        return error ? { ok: false, error } : { ok: true, sessionId, messageId: 'test-' + calls.length }
      },
    },
  })
  return { service, calls }
}

/* ------------------------------------------------------------ identity */

await test('identity: 小鱼塘里的 chonkyfish 会话是鱼鱼会话', () => {
  assert.equal(isFishHeader(fishHeader({ cwd: '/tmp/home/小鱼塘' }), { workspaceRoot: '/tmp/home/小鱼塘', pathSemantics: platform }), true)
  assert.equal(
    isFishHeader(fishHeader({ cwd: '/tmp/home/小鱼塘/sub' }), { workspaceRoot: '/tmp/home/小鱼塘', pathSemantics: platform }),
    true,
    '小鱼塘子目录也算',
  )
})

await test('identity: preset 不对 / 是 subagent / 是隔壁目录 都不是鱼鱼会话', () => {
  const options = { workspaceRoot: '/tmp/home/小鱼塘', pathSemantics: platform }
  assert.equal(isFishHeader(fishHeader({ agentPreset: 'default' }), options), false)
  assert.equal(isFishHeader(fishHeader({ origin: 'subagent' }), options), false)
  assert.equal(isFishHeader(fishHeader({ delegationDepth: 1 }), options), false)
  assert.equal(isFishHeader(fishHeader({ cwd: '/tmp/home/小鱼塘2' }), options), false)
  assert.equal(isFishHeader(null, options), false)
})

/* ----------------------------------------------------------- narration */

await test('narration: 默认旁白有「不是主人的话」与不要提系统/时间的约束', () => {
  const now = new Date(2026, 9, 28, 15, 0).getTime()
  assert.equal(timeBucket(now), '下午')
  const text = defaultNarration({ now })
  assert.ok(text.includes('鱼塘旁白'))
  assert.ok(text.includes('不是主人的话'))
  assert.ok(text.includes('不要提时间'))
  assert.ok(text.includes('鱼鱼口吻'))
  assert.ok(text.includes('不要假装主人刚刚说了什么'))
})

await test('narration: 主动消息来源与主人发言分离', () => {
  assert.equal(NUDGE_SOURCE.kind, 'chonkyfish-nudge')
  assert.equal(NUDGE_SOURCE.form, 'notice')
  assert.equal(NUDGE_SOURCE.summary, '大肥鱼主动来找你了')
})

/* --------------------------------------------------------------- store */

await test('store: 面板会话 id 落盘，重启后还能读到', () => {
  const workspace = makeHome()
  try {
    const store = createProactiveStore({ file: workspace.storePath })
    assert.equal(store.setActiveSession('session-abc'), true)
    assert.equal(store.activeSessionId(), 'session-abc')
    const reopened = createProactiveStore({ file: workspace.storePath })
    assert.equal(reopened.activeSessionId(), 'session-abc')
    const raw = JSON.parse(readFileSync(workspace.storePath, 'utf8'))
    assert.equal(raw.version, 2)
    assert.equal(raw.activeSessionId, 'session-abc')
  } finally {
    workspace.cleanup()
  }
})

await test('store: 非法会话 id 不会覆盖已有值', () => {
  const workspace = makeHome()
  try {
    const store = createProactiveStore({ file: workspace.storePath })
    store.setActiveSession('session-abc')
    assert.equal(store.setActiveSession(''), false)
    assert.equal(store.setActiveSession(null), false)
    assert.equal(store.setActiveSession('   '), false)
    assert.equal(store.activeSessionId(), 'session-abc')
  } finally {
    workspace.cleanup()
  }
})

await test('store: 发送计数/最近记录按本地日期累加', () => {
  const workspace = makeHome()
  try {
    const now = new Date(2026, 9, 28, 15, 0).getTime()
    const store = createProactiveStore({ file: workspace.storePath, now: () => now })
    store.noteSend({ at: now, kind: 'manual', sessionId: 's1', messageId: 'm1' })
    store.noteSend({ at: now + 1000, kind: 'manual', sessionId: 's1', messageId: 'm2' })
    assert.equal(store.countFor(now), 2)
    assert.equal(store.lastSentAt(), now + 1000)
    const snapshot = store.snapshot()
    assert.equal(snapshot.recent.length, 2)
    assert.equal(snapshot.recent[1].kind, 'manual')
    assert.equal(snapshot.counts[dateKey(now)], 2)
  } finally {
    workspace.cleanup()
  }
})

await test('store: 坏文件/旧版本回落到空状态，不抛错', () => {
  const workspace = makeHome()
  try {
    writeFileSync(workspace.storePath, '{"version":1,"lastSessionId":"old"}', 'utf8')
    const store = createProactiveStore({ file: workspace.storePath })
    assert.equal(store.activeSessionId(), null)
    assert.equal(store.lastSentAt(), null)
    assert.equal(store.snapshot().version, 2)
  } finally {
    workspace.cleanup()
  }
})

await test('unread-label: 0 / N / 99+', () => {
  assert.equal(formatProactiveNavLabel('大肥鱼', 0), '大肥鱼')
  assert.equal(formatProactiveNavLabel('大肥鱼', 3), '大肥鱼 3')
  assert.equal(formatProactiveNavLabel('大肥鱼', 99), '大肥鱼 99')
  assert.equal(formatProactiveNavLabel('大肥鱼', 100), '大肥鱼 99+')
  assert.equal(formatProactiveNavLabel('ChonkyFish', 2), 'ChonkyFish 2')
})

await test('store: unreadCount 落盘；panelFocused 仅内存；缺字段默认 0/false', () => {
  const workspace = makeHome()
  try {
    const store = createProactiveStore({ file: workspace.storePath })
    assert.equal(store.unreadCount(), 0)
    assert.equal(store.panelFocused(), false)
    store.bumpUnread()
    store.bumpUnread()
    assert.equal(store.unreadCount(), 2)
    store.setPanelFocused(true)
    assert.equal(store.panelFocused(), true)
    const raw = JSON.parse(readFileSync(workspace.storePath, 'utf8'))
    assert.equal(raw.unreadCount, 2)
    assert.equal('panelFocused' in raw, false)
    const reopened = createProactiveStore({ file: workspace.storePath })
    assert.equal(reopened.unreadCount(), 2)
    assert.equal(reopened.panelFocused(), false)
    reopened.clearUnread()
    assert.equal(reopened.unreadCount(), 0)
    for (let i = 0; i < 1005; i += 1) reopened.bumpUnread()
    assert.equal(reopened.unreadCount(), 999)
  } finally {
    workspace.cleanup()
  }
})

/* ------------------------------------------------------------ service */

await test('service: 没有面板会话时拒绝发送，绝不猜一条会话', async () => {
  const workspace = makeHome()
  try {
    const { service, calls } = makeService(workspace)
    const result = await service.send({})
    assert.equal(result.ok, false)
    assert.equal(result.error, 'no-panel-session')
    assert.deepEqual(calls, [])
    assert.equal(service.inspect().automatic, false)
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: 配置里关掉主动消息时拒绝发送', async () => {
  const workspace = makeHome()
  try {
    const { service, calls } = makeService(workspace, { enabled: false })
    service.registerActiveSession('session-panel')
    const result = await service.send({})
    assert.equal(result.ok, false)
    assert.equal(result.error, 'proactive-disabled')
    assert.deepEqual(calls, [])
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: 只投面板当前会话，成功后才计数', async () => {
  const workspace = makeHome()
  try {
    const now = new Date(2026, 9, 28, 15, 0).getTime()
    const panelSession = 'session-panel'
    const { service, calls } = makeService(workspace, { now: () => now })
    service.registerActiveSession(panelSession)
    const result = await service.send({})
    assert.equal(result.ok, true)
    assert.deepEqual(calls.map(call => call.sessionId), [panelSession], '只投面板会话')
    assert.ok(calls[0].text.includes('鱼塘旁白'))
    assert.equal(service.inspect().store.recent[0].messageId, result.messageId)
    assert.equal(service.inspect().store.recent.length, 1)
    assert.equal(service.inspect().store.recent[0].kind, 'manual')
    assert.equal(service.inspect().activeSessionId, panelSession)
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: 显式 sessionId 可以覆盖面板会话', async () => {
  const workspace = makeHome()
  try {
    const { service, calls } = makeService(workspace)
    service.registerActiveSession('session-panel')
    const result = await service.send({ sessionId: 'session-explicit', narration: '自定义旁白' })
    assert.equal(result.ok, true)
    assert.deepEqual(calls, [{ sessionId: 'session-explicit', text: '自定义旁白' }])
    assert.equal(service.inspect().activeSessionId, 'session-panel')
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: 投递失败透传原因，不另选会话，不记发送和未读', async () => {
  const workspace = makeHome()
  try {
    for (const error of ['resolve-refused', 'identity-mismatch', 'agent-busy', 'delivery-unconfirmed']) {
      const { service, calls } = makeService(workspace, { error })
      service.registerActiveSession('session-panel')
      assert.deepEqual(await service.send({ narration: 'hi' }), { ok: false, error })
      assert.deepEqual(calls, [{ sessionId: 'session-panel', text: 'hi' }])
      assert.equal(service.inspect().store.recent.length, 0)
      assert.equal(service.inspect().unreadCount, 0)
      service.dispose()
    }
  } finally {
    workspace.cleanup()
  }
})

await test('service: 面板会话 id 跨服务实例保留（Host 重启后仍能投）', async () => {
  const workspace = makeHome()
  try {
    const { service: first } = makeService(workspace)
    first.registerActiveSession('session-panel')
    first.dispose()

    const { service: second, calls } = makeService(workspace)
    assert.equal(second.inspect().activeSessionId, 'session-panel')
    assert.equal((await second.send({ narration: 'hi' })).ok, true)
    assert.deepEqual(calls, [{ sessionId: 'session-panel', text: 'hi' }])
    second.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: 只保留能力，不再暴露任何定时器入口', () => {
  const workspace = makeHome()
  try {
    const { service } = makeService(workspace)
    assert.equal(typeof service.start, 'undefined')
    assert.equal(typeof service.tick, 'undefined')
    assert.equal(typeof service.forceNudge, 'undefined')
    assert.equal(typeof service.send, 'function')
    assert.equal(typeof service.registerActiveSession, 'function')
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

await test('service: send 成功且未 focus 时 unread+1；focused 时不加；focus true 清零', async () => {
  const workspace = makeHome()
  try {
    const { service } = makeService(workspace)
    const bound = service.registerActiveSession('session-panel')
    assert.equal(bound.ok, true)
    assert.equal(service.inspect().unreadCount, 0)
    assert.equal(service.inspect().panelFocused, false)
    assert.equal((await service.send({ narration: 'hi' })).ok, true)
    assert.equal(service.inspect().unreadCount, 1)
    const focused = service.registerActiveSession('session-panel', { panelFocused: true })
    assert.equal(focused.unreadCount, 0)
    assert.equal(focused.panelFocused, true)
    assert.equal((await service.send({ narration: 'again' })).ok, true)
    assert.equal(service.inspect().unreadCount, 0)
    service.registerActiveSession('session-panel', { panelFocused: false })
    assert.equal((await service.send({ narration: 'later' })).ok, true)
    assert.equal(service.inspect().unreadCount, 1)
    const cleared = service.clearUnread()
    assert.equal(cleared.unreadCount, 0)
    assert.equal(cleared.panelFocused, true)
    service.dispose()
  } finally {
    workspace.cleanup()
  }
})

/* -------------------------------------------------------------- report */

await new Promise((resolve) => setTimeout(resolve, 10))
const failures = results.filter((item) => !item.ok)
for (const failure of failures) {
  console.error('✗ ' + failure.name)
  if (failure.error) console.error(failure.error)
}
if (failures.length > 0) {
  console.error(`proactive: ${results.length - failures.length}/${results.length} passed`)
  process.exitCode = 1
} else {
  console.log(`proactive: ${results.length}/${results.length} passed`)
}
