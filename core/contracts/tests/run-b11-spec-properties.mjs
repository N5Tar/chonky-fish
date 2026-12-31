import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as spec from '../spec.ts'

const { DESKTOP, EPISODES, LIMITS, ROUTES } = spec

function random(seed) {
  return n => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor(seed * n / 2 ** 32)
  }
}

test('所有共享规格均为可无损传输的只读数据，嵌套授权表也拒绝增删改', () => {
  const data = { ...spec }
  const saved = JSON.stringify(data)
  assert.deepEqual(JSON.parse(saved), data)
  const next = random(0xb11001)
  const todo = Object.values(data)
  for (const value of todo) {
    if (value === null || typeof value !== 'object') continue
    assert.ok(Object.isFrozen(value), JSON.stringify(value).slice(0, 100))
    const keys = Object.keys(value)
    todo.push(...Object.values(value))
    // __proto__ 继承的 setter 会静默忽略数字，需用对象检验原型确实不可替换。
    assert.equal(Reflect.setPrototypeOf(value, {}), false)
    for (const key of [...keys, 'constructor', String(next(10000))]) {
      assert.equal(Reflect.set(value, key, next(10000)), false)
      if (Object.hasOwn(value, key)) assert.equal(Reflect.deleteProperty(value, key), false)
    }
  }
  assert.equal(JSON.stringify(data), saved)
})

test('业务与桌面路由经过 URL 解析仍唯一，查询参数不会改写路径', () => {
  const next = random(0xb11002)
  const paths = new Set()
  for (const table of [ROUTES, DESKTOP.routes]) {
    for (const path of Object.values(table)) {
      assert.equal(path.startsWith('/chonkyfish/'), table === ROUTES)
      assert.match(path, /^\/(?:[\w.-]+\/)*[\w.-]*$/)
      const key = path.toLowerCase().replace(/\/$/, '')
      assert.ok(!paths.has(key), path)
      paths.add(key)
      for (let n = 0; n < 12; n++) {
        const url = new URL(path, 'http://localhost')
        url.searchParams.append('q', ['../', '#', '?', '中文', '//', '%2f'][next(6)] + next(1000))
        assert.equal(url.origin, 'http://localhost')
        assert.equal(url.pathname, path)
      }
    }
  }
})

test('定时任务页面与工作台的操作集仅在项目和会话查询相交', () => {
  const { actions, workOps } = DESKTOP.scheduledTasks
  const common = ['projects', 'sessions']
  const page = [...common, 'list', 'runs', 'create', 'update', 'enable', 'disable', 'delete', 'trial']
  const work = [...common, 'resolve', 'delegate', 'start', 'inspect']
  const next = random(0xb11003)
  for (const op of new Set([...actions, ...workOps, ...page, ...work, '__proto__', 'constructor'])) {
    for (const name of [op, op.toUpperCase(), op + ' ', op + next(1000)]) {
      assert.equal(actions.includes(name), page.includes(name), name)
      assert.equal(workOps.includes(name), work.includes(name), name)
    }
  }
  assert.notEqual(DESKTOP.work.companion.permission, DESKTOP.work.companion.reportPermission)
})

test('陪伴与工作台的记忆根、提取技能及工具标识隔离，常驻分区不含事件', () => {
  const m = EPISODES
  assert.notEqual(m.workTool, m.searchTool)
  assert.notEqual(m.companionExtractionSkill, m.workExtractionSkill)
  assert.deepEqual(m.zones, [...m.residentZones, 'episodes'])
  assert.ok(!m.residentZones.includes('episodes'))
  const roots = [m.root, m.residentRoot, m.workResidentRoot]
  const next = random(0xb11004)
  for (const segment of [...roots, spec.HOME_DIR, DESKTOP.dataDir]) {
    assert.doesNotMatch(segment, /^(?:\.{0,2})$|[\\/:]/)
  }
  for (const separator of ['/', '\\']) {
    for (let i = 0; i < 128; i++) {
      const suffix = ['work', 'tmp', '会话'][next(3)] + next(1e6)
      const paths = roots.map(root => [root, suffix].join(separator).toLowerCase())
      assert.equal(new Set(paths).size, roots.length)
    }
  }
  assert.notEqual(spec.HOME_DIR.toLowerCase(), DESKTOP.dataDir.toLowerCase())
})

test('视口横竖互换保持面积和边界，决策、清理与调度默认值可执行', () => {
  const { browserControl: c, jevModel: model, settledRetention: retention } = DESKTOP.work
  for (const pair of Object.values(c.presets)) {
    assert.equal(pair.length, 2)
    for (const [w, h] of [pair, [...pair].reverse()]) {
      assert.ok([w, h].every(x => Number.isInteger(x) && x >= c.minDimension && x <= c.maxDimension))
      assert.ok(w * h <= c.maxArea)
    }
  }
  const j = c.jev
  assert.ok(j.defaultMaxSteps > 0 && j.defaultMaxSteps <= j.maxGoalSteps)
  assert.ok(j.minGoalTimeoutMs <= j.defaultTimeoutMs && j.defaultTimeoutMs <= j.maxGoalTimeoutMs)
  assert.ok(model.idleMinutes.includes(model.defaultIdleMinutes))
  assert.ok(retention.disabledValue < retention.minDays && retention.minDays <= retention.defaultDays &&
    retention.defaultDays <= retention.maxDays)
  const s = LIMITS.schedule
  assert.ok(s.scanContinueMs > 0 && s.scanContinueMs <= s.timerSliceMs && s.timerSliceMs <= s.misfireGraceMs)
  assert.ok(s.maxBackoffAccumMs <= s.maxTimerMs && s.maxTimerMs <= 2 ** 31 - 1)
  assert.ok(LIMITS.voicePreviewTextChars <= LIMITS.voiceTextChars)
  assert.ok(LIMITS.voiceAudioBytes <= LIMITS.voiceMaxSavedBytes)
})
