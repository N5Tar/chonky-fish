import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import jsxRuntime from 'react/jsx-runtime'
import {
  buildSparklineGeometry,
  buildTrendChartGeometry,
  computeSkillDashboardView,
  computeSuccessRate,
  computeTokenBreakdown,
  computeToolDashboardMetrics,
  formatCompactNumber,
  formatExactTokenTotal,
  formatHitRate,
  formatInteger,
  formatRelativeOffset,
  formatTaskDuration,
  formatTimelineOffsetMs,
  niceAxisMax,
  parseTaskTokenMissingReason,
  queueUsagePercent,
  resolveCoverageMissingReason,
  resolveReadableTaskTitle,
  resolveSummaryDurationReason,
  resolveSummaryRateReason,
  resolveTaskDisplayInfo,
  resolveTaskTokenMissingReason,
  resolveTokenCacheReadState,
  resolveTokenHitRateReason,
  resolveUsageMissingReason,
  ringValueSizeTier,
  sortDashboardTools,
  totalTaskPages,
} from '../algorithms/monitor-dashboard.ts'

function seededRand(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function createFakeTimers() {
  let nextId = 1
  const timers = new Map()
  return {
    timers,
    setTimeout(fn, delay) {
      const id = nextId++
      timers.set(id, { id, fn, delay })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    flushAll() {
      const batch = [...timers.values()]
      timers.clear()
      for (const item of batch) item.fn()
    },
    get activeCount() {
      return timers.size
    },
  }
}

function loadDashboardHarness({ locale = 'zh-CN' } = {}) {
  const bundle = buildSync({
    stdin: {
      contents: `
        export { mountMonitor } from './monitor.tsx'
        export { syncLocale } from '../i18n.ts'
      `,
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'monitor-dashboard-test.ts',
    },
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    bundle: true,
    write: false,
  }).outputFiles[0].text

  const fakeTimers = createFakeTimers()
  const pane = { tree: null }
  const metrics = { cleanups: 0, writesAfterUnmount: 0, commits: 0 }
  let active = null
  let cursor = 0

  const unmount = target => {
    target.mounted = false
    for (const slot of target.hooks) {
      if (slot.unsubscribe) {
        metrics.cleanups++
        slot.unsubscribe()
        slot.unsubscribe = undefined
      }
    }
  }

  const render = () => {
    if (!active) return (pane.tree = null)
    cursor = 0
    pane.tree = active.type(active.props)
  }

  const react = {
    Fragment: jsxRuntime.Fragment,
    useState(initial) {
      const target = active
      const slot = target.hooks[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slot.value, next => {
        if (!target.mounted) return void metrics.writesAfterUnmount++
        slot.value = typeof next === 'function' ? next(slot.value) : next
      }]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const target = active
      const idx = cursor++
      const prev = target.hooks[idx]
      if (!prev || prev.subscribe !== subscribe) {
        prev?.unsubscribe?.()
        const unsubscribe = subscribe(() => {
          if (!target.mounted) return void metrics.writesAfterUnmount++
          render()
        })
        target.hooks[idx] = { subscribe, unsubscribe }
      }
      return getSnapshot()
    },
  }

  const reactDomClient = {
    createRoot: () => ({
      render(el) {
        metrics.commits++
        if (el == null) {
          if (active) unmount(active)
          active = null
          return (pane.tree = null)
        }
        if (active?.type !== el.type) {
          if (active) unmount(active)
          active = { type: el.type, props: el.props, hooks: [], mounted: true }
        } else {
          active.props = el.props
        }
        render()
      },
    }),
  }

  const mod = { exports: {} }
  const req = id => ({ react, 'react/jsx-runtime': jsxRuntime, 'react-dom/client': reactDomClient })[id]
  vm.runInNewContext(bundle, {
    module: mod,
    exports: mod.exports,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    require: id => {
      const hit = req(id)
      if (!hit) throw new Error(`Unexpected import: ${id}`)
      return hit
    },
  })

  mod.exports.syncLocale({ resolvedLocale: locale })

  // Walk React element trees, expanding function components when needed.
  const expand = node => {
    let cur = node
    let guard = 0
    while (cur && typeof cur === 'object' && typeof cur.type === 'function' && guard++ < 10) {
      cur = cur.type(cur.props)
    }
    return cur
  }
  const kidsOf = n => {
    if (!n || typeof n !== 'object' || !('props' in n) || n.props?.children == null) return []
    return [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  }
  const isEl = n => n != null && typeof n === 'object' && 'props' in n && 'type' in n

  // Render full expanded snapshot including nested function components so we can inspect SVG/table/tooltip nodes.
  const snapshotHooks = new Map()
  const renderDeep = (node, path = '0') => {
    if (!isEl(node)) return node
    if (typeof node.type === 'function') {
      const hooks = snapshotHooks.get(path) ?? []
      snapshotHooks.set(path, hooks)
      const savedActive = active
      const savedCursor = cursor
      active = { hooks, mounted: true }
      cursor = 0
      const out = node.type(node.props)
      active = savedActive
      cursor = savedCursor
      return renderDeep(out, path + '.f')
    }
    const rawKids = kidsOf(node)
    const expandedKids = rawKids.map((child, idx) => renderDeep(child, `${path}.${child?.key ?? idx}`))
    return { type: node.type, props: { ...node.props, children: expandedKids } }
  }

  const getDeep = () => (pane.tree ? renderDeep(pane.tree) : null)
  const findAll = (n, pred, out = []) => {
    if (isEl(n)) {
      if (pred(n)) out.push(n)
      for (const c of kidsOf(n)) findAll(c, pred, out)
    }
    return out
  }
  const textOf = n => isEl(n) ? kidsOf(n).map(textOf).join('') : (n == null || typeof n === 'boolean' ? '' : String(n))
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve))
    render()
  }
  const click = n => {
    assert.ok(n, 'expected clickable node')
    assert.notEqual(n.props.disabled, true)
    n.props.onClick?.({ stopPropagation() {} })
    render()
  }
  const change = (n, value) => {
    assert.ok(n, 'expected input/select node')
    n.props.onChange?.({ target: { value }, currentTarget: { value } })
    render()
  }
  const keyDown = (n, key, extra = {}) => {
    assert.ok(n, 'expected keydown node')
    n.props.onKeyDown?.({ key, preventDefault() {}, nativeEvent: { isComposing: false }, ...extra })
    render()
  }
  const fire = (n, handler, event = {}) => {
    assert.ok(n, `expected node for ${handler}`)
    n.props[handler]?.(event)
    render()
  }

  return {
    mountMonitor: mod.exports.mountMonitor,
    syncLocale: mod.exports.syncLocale,
    fakeTimers,
    pane,
    metrics,
    getDeep,
    findAll,
    textOf,
    kidsOf,
    click,
    change,
    keyDown,
    fire,
    flush,
    expand,
  }
}

function makeDashboardPayload(overrides = {}) {
  const trend = [
    { date: '2026-12-25', total: 5, failed: 1, completed: 4, medianMs: 42_000, hitRate: 0.72 },
    { date: '2026-12-26', total: 8, failed: 0, completed: 8, medianMs: 38_000, hitRate: 0.8 },
    { date: '2026-12-27', total: 6, failed: 2, completed: 4, medianMs: 55_000, hitRate: null },
    { date: '2026-12-28', total: 10, failed: 1, completed: 9, medianMs: 30_000, hitRate: 0.9 },
    { date: '2026-12-29', total: 4, failed: 0, completed: 4, medianMs: 0, hitRate: 0 },
    { date: '2026-12-30', total: 12, failed: 1, completed: 11, medianMs: 65_000, hitRate: 0.81 },
    { date: '2026-12-31', total: 7, failed: 0, completed: 6, medianMs: 45_000, hitRate: 0.85 },
  ]
  const recent = [
    {
      taskId: 't-1', projectId: 'proj-a', turns: 2, updatedAt: '2026-12-31T10:00:00Z', relation: 'new',
      title: '优化监控查询', status: 'running', startedAt: '2026-12-31T09:58:00Z', durationMs: 45_000,
      tools: 4, tokens: 12_400, retries: 0, verified: null, gap: false,
    },
    {
      taskId: 't-2', projectId: 'proj-b', turns: 3, updatedAt: '2026-12-31T09:30:00Z', relation: 'rework',
      title: '修复会话切换异常', status: 'failed', startedAt: '2026-12-31T09:20:00Z', durationMs: 125_000,
      tools: 6, tokens: null, retries: 1, verified: false, gap: true,
    },
    {
      taskId: 't-3', projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T09:00:00Z', relation: 'continue',
      title: '补充文档说明', status: 'completed', startedAt: '2026-12-31T08:59:00Z', durationMs: 0,
      tools: 0, tokens: 0, retries: null, verified: true, gap: false,
    },
    {
      taskId: 't-4', projectId: 'proj-unmapped-long-id', turns: 1, updatedAt: '2026-12-31T08:30:00Z', relation: 'review',
      title: '检查回归测试', status: 'cancelled', startedAt: '2026-12-31T08:28:00Z', durationMs: null,
      tools: 2, tokens: 500, retries: 0, verified: false, gap: false,
    },
    {
      taskId: 't-5-extra', projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T08:00:00Z', relation: 'new',
      title: '多余的第五条', status: 'completed', startedAt: '2026-12-31T07:59:00Z', durationMs: 5_000,
      tools: 1, tokens: 200, retries: 0, verified: true, gap: false,
    },
  ]
  const base = {
    tools: [
      { name: 'Read', count: 12, failed: 0, timed: 10, total: 2400, average: 240 },
      { name: 'Shell', count: 8, failed: 2, timed: 8, total: 16000, average: 2000 },
      { name: 'Grep', count: 4, timed: 0, total: null, average: null },
    ],
    skills: [
      { name: 'code-review', count: 6 },
      { name: 'debug-with-evidence', count: 3 },
    ],
    context: {
      budgetChars: 4000,
      turns: 20,
      injectedTurns: 18,
      totalInjectedChars: 36000,
      averageInjectedChars: 2000,
      maxInjectedChars: 3800,
      blocks: [
        { name: 'residentMemory', count: 18, totalChars: 22000, averageChars: 1222, maxChars: 1800 },
        { name: 'otherTools', count: 10, totalChars: 14000, averageChars: 1400, maxChars: 2000 },
        { name: 'workbenchInstructions', count: 0, totalChars: 0, averageChars: null, maxChars: 0 },
      ],
      projects: [
        {
          projectId: 'proj-a', residentChars: 4200, budgetChars: 4000, truncated: true, turns: 12, injectedResidentChars: 15000,
          zones: {
            preferences: { count: 2, chars: 1500 },
            pitfalls: { count: 2, chars: 1400 },
            workflows: { count: 2, chars: 1300 },
            episodes: { count: 9 },
          },
        },
      ],
    },
    taskAnalysis: {
      status: 'stopped',
      pending: 3,
      tasks: [{ taskId: 'sneaky', projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T08:00:00Z', relation: 'new' }],
    },
    dashboard: {
      summary: {
        total: 52,
        completed: 46,
        failed: 5,
        retried: null,
        verified: 0,
        medianMs: 42_000,
        p95Ms: 185_000,
        skillTurns: 8,
        turns: 20,
      },
      trend,
      recent,
      tasks: recent.slice(0, 4),
      matched: 19,
      page: 0,
      pageSize: 8,
      usage: {
        input: 1200,
        output: 300,
        read: 810,
        write: 100,
        validInput: 1000,
        validRequests: 2,
        requests: 3,
        writeRequests: 1,
        unknownInput: 200,
        providers: [
          {
            name: 'Codex', input: 1000, output: 200, read: 810, write: 0,
            validInput: 1000, validRequests: 2, requests: 2, writeRequests: 0, unknownInput: 0,
          },
          {
            name: 'Harness', input: 200, output: 100, read: null, write: 100,
            validInput: 0, validRequests: 0, requests: 1, writeRequests: 1, unknownInput: 200,
          },
        ],
        unassigned: 2,
        partial: true,
      },
      health: {
        queued: 12,
        capacity: 256,
        batchSize: 64,
        flushIntervalMs: 100,
        affectedTasks: 1,
        gapCount: 3,
        gaps: [
          { at: '2026-12-31T09:25:00Z', reason: 'overflow', count: 4, projectId: 'proj-b', taskId: 't-2', title: '修复会话切换异常' },
          { at: '2026-12-31T09:10:00Z', reason: 'write-failed', count: null },
        ],
      },
    },
  }
  return { ...base, ...overrides, dashboard: { ...base.dashboard, ...(overrides.dashboard ?? {}) } }
}

test('监控仪表盘算法严格区分 0 与未知并复核设计文档 4.4 缓存口径', () => {
  assert.equal(formatHitRate(0, 100), '0.0%')
  assert.equal(formatHitRate(810, 1000), '81.0%')
  assert.equal(formatHitRate(null, 1000), null)
  assert.equal(formatHitRate(810, 0), null)

  // Design doc 4.4 example: (900, 810) + (100, 0) => 81.0% (2/2).
  const full = computeTokenBreakdown({
    input: 1000, output: 200, read: 810, write: 0,
    validInput: 1000, validRequests: 2, requests: 2, writeRequests: 1, unknownInput: 0,
  })
  assert.equal(full.hitRate, '81.0%')
  assert.equal(full.coverage, '100.0%')
  assert.equal(full.cacheRead, 810)
  assert.equal(full.otherKnown, 190)
  assert.equal(full.total, 1200)
  assert.equal(full.totalPartial, false)

  // Missing read on second request => 810/900 = 90.0% (1/2).
  const partial = computeTokenBreakdown({
    input: 1000, output: null, read: 810, write: null,
    validInput: 900, validRequests: 1, requests: 2, writeRequests: 0, unknownInput: 100,
  })
  assert.equal(partial.hitRate, '90.0%')
  assert.equal(partial.coverage, '50.0%')
  assert.equal(partial.total, 1000)
  assert.equal(partial.totalPartial, true)
  assert.equal(partial.missingRequests, 1)

  // Explicit zero hit rate on valid input.
  const zeroHit = computeTokenBreakdown({
    input: 500, output: 0, read: 0, write: 0,
    validInput: 500, validRequests: 1, requests: 1, writeRequests: 1, unknownInput: 0,
  })
  assert.equal(zeroHit.hitRate, '0.0%')
  assert.equal(zeroHit.cacheRead, 0)
  assert.equal(zeroHit.otherKnown, 500)
  assert.equal(zeroHit.output, 0)
  assert.equal(zeroHit.barSplit.readPercent, 0)

  // Missing cache fields & unsplit input fallback never claim unknownInput is 0.
  const unsplit = computeTokenBreakdown({
    input: 400, output: 100, read: null, write: null,
    validInput: 0, validRequests: 0, requests: 1, writeRequests: 0, unknownInput: null,
  })
  assert.equal(unsplit.hitRate, null)
  assert.equal(unsplit.unsplitInput, 400)
  assert.equal(unsplit.unknownInput, null)
  assert.equal(unsplit.barSplit, null)

  // Durations & compact numbers.
  assert.equal(formatTaskDuration(null, '分', '秒'), null)
  assert.equal(formatTaskDuration(0, '分', '秒'), '0 ms')
  assert.equal(formatTaskDuration(450, '分', '秒'), '450 ms')
  assert.equal(formatTaskDuration(45_000, '分', '秒'), '45秒')
  assert.equal(formatTaskDuration(125_000, '分', '秒'), '2分05秒')
  assert.equal(formatTaskDuration(125_000, '分', '秒', true), '2m05s')
  assert.equal(formatCompactNumber(0), '0')
  assert.equal(formatCompactNumber(1500), '1.5K')
  assert.equal(formatCompactNumber(2_500_000), '2.50M')
  assert.equal(formatCompactNumber(null), null)
  assert.equal(formatTimelineOffsetMs('2026-12-31T10:01:05Z', '2026-12-31T10:00:00Z'), 65_000)
  assert.equal(formatTimelineOffsetMs('2026-12-31T09:59:00Z', '2026-12-31T10:00:00Z'), null)
  assert.equal(formatRelativeOffset(65_000, '分', '秒'), '+1分05秒')

  // Success rate, tool failed aggregation, skill share.
  assert.deepEqual(computeSuccessRate(0, 0), { rate: null, label: null, denominator: 0 })
  assert.equal(computeSuccessRate(0, 2).label, '0.0%')
  assert.equal(computeToolDashboardMetrics([]).failedTotal, 0)
  assert.equal(computeToolDashboardMetrics([
    { name: 'a', count: 2, failed: 0, timed: 0, total: null, average: null },
    { name: 'b', count: 1, timed: 0, total: null, average: null },
  ]).failedTotal, null)
  const mixedSorted = sortDashboardTools([
    { name: 'missing', count: 1, timed: 0, total: null, average: null },
    { name: 'zero', count: 1, failed: 0, timed: 0, total: null, average: null },
    { name: 'two', count: 1, failed: 2, timed: 0, total: null, average: null },
  ], '', 'failed', 1)
  assert.deepEqual(mixedSorted.map(r => r.name), ['zero', 'two', 'missing'])

  const skillsNoTurns = computeSkillDashboardView([{ name: 's1', count: 2 }], 0, '', 'share', -1)
  assert.equal(skillsNoTurns.rows[0].share, null)
  assert.equal(totalTaskPages(0, 8), 1)
  assert.equal(totalTaskPages(17, 8), 3)
  assert.equal(queueUsagePercent(300, 256), 100)
  assert.equal(queueUsagePercent(10, 0), 0)

  // Sparkline & trend edge cases: empty, single point, nulls, constant values.
  assert.deepEqual(buildSparklineGeometry([]), { paths: [], singlePoint: null })
  assert.ok(buildSparklineGeometry([5]).singlePoint)
  assert.equal(buildSparklineGeometry([null, 3, null, 7, 9]).paths.length, 1)
  assert.equal(buildSparklineGeometry([4, 4, 4]).paths.length, 1)
  assert.equal(niceAxisMax(0), 4)
  assert.equal(niceAxisMax(12) % 4, 0)
  assert.equal(buildTrendChartGeometry([]).points.length, 0)
  const oneDay = buildTrendChartGeometry([{ date: '2026-12-31', total: 3, failed: 1, completed: 2, medianMs: 1000, hitRate: 0.5 }])
  assert.equal(oneDay.points.length, 1)
  assert.ok(Number.isFinite(oneDay.points[0].x))
})

test('七视图完整交互：默认总览7天、悬停提示、过滤搜索节流、健康缺口、统一详情与返回保留页码', async () => {
  const h = loadDashboardHarness({ locale: 'zh-CN' })
  const calls = []
  let payload = makeDashboardPayload()
  const detailPayload = (taskId, page = 0) => makeDashboardPayload({
    dashboard: {
      ...payload.dashboard,
      page,
      detail: {
        task: {
          taskId, projectId: 'proj-b', turns: 2, updatedAt: '2026-12-31T09:30:00Z', relation: 'rework',
          title: '修复会话切换异常', status: 'failed', startedAt: '2026-12-31T09:20:00Z', durationMs: 125_000,
          tools: 6, tokens: 1200, retries: 1, verified: false, gap: true,
        },
        waitMs: 8_000,
        children: 0,
        events: [
          { at: '2026-12-31T09:20:00Z', kind: 'start', label: 'proj-b' },
          { at: '2026-12-31T09:20:02Z', kind: 'context', chars: 1800 },
          { at: '2026-12-31T09:20:10Z', kind: 'tool', label: 'Shell', status: 'failed', durationMs: 3200 },
          { at: '2026-12-31T09:19:00Z', kind: 'retry', label: '早于起点时间回退' },
          { at: '2026-12-31T09:22:05Z', kind: 'finish', status: 'failed' },
        ],
        calls: {
          tools: [{ name: 'Shell', count: 3, failed: 1, timed: 3, total: 9000, average: 3000 }],
          skills: [{ name: 'debug-with-evidence', count: 2 }],
        },
        usage: {
          input: 1000, output: 200, read: 0, write: null,
          validInput: 1000, validRequests: 1, requests: 1, writeRequests: 0, unknownInput: 0,
        },
        truncated: true,
      },
    },
  })

  const workspace = {
    callMonitor(input) {
      calls.push(input)
      if (input?.taskId) return Promise.resolve(detailPayload(input.taskId, input?.page ?? 0))
      return Promise.resolve({
        ...payload,
        dashboard: {
          ...payload.dashboard,
          page: input?.page ?? 0,
        },
      })
    },
    view: () => ({ state: { projects: [{ id: 'proj-a', name: 'ChonkyFish' }, { id: 'proj-b', name: 'Workbench' }] } }),
  }

  const monitor = h.mountMonitor(h.pane, workspace, { onBack() {}, onDrawer() {} })
  monitor.show(true)
  await h.flush()

  // Initial query passes exact { days: 7 } and lands on Overview without demo copy.
  assert.deepEqual(structuredClone(calls[0]), { days: 7 })
  let tree = h.getDeep()
  const fullText = h.textOf(tree)
  assert.match(fullText, /任务监控/)
  assert.doesNotMatch(fullText, /模拟数据|设计预览/)
  const navButtons = () => h.findAll(h.getDeep(), n => n.type === 'nav')[0]
    ? h.findAll(h.findAll(h.getDeep(), n => n.type === 'nav')[0], b => b.type === 'button')
    : []
  assert.deepEqual(navButtons().map(h.textOf), ['总览', '任务', '工具', 'Skills', 'Token', '上下文', '采集健康'])
  assert.equal(navButtons()[0].props['aria-pressed'], true)

  // Recent tasks strictly capped at 4 items.
  const recentRows = h.findAll(tree, n => n.type === 'tr' && String(n.props.className).includes('mon-click'))
  assert.equal(recentRows.length, 4)

  // Daily trend hover tooltip works via pointer and keyboard focus.
  const hitRects = h.findAll(tree, n => n.type === 'rect' && n.props.className === 'mon-hit')
  assert.equal(hitRects.length, 7)
  h.fire(hitRects[3], 'onPointerEnter')
  assert.match(h.textOf(h.findAll(h.getDeep(), n => n.props.role === 'tooltip')[0]), /12\/28.*任务 10 \/ 失败 1/)
  h.fire(hitRects[3], 'onPointerLeave')
  assert.equal(h.findAll(h.getDeep(), n => n.props.role === 'tooltip').length, 0)
  h.fire(hitRects[0], 'onFocus')
  assert.match(h.textOf(h.findAll(h.getDeep(), n => n.props.role === 'tooltip')[0]), /12\/25.*任务 5 \/ 失败 1/)
  h.fire(hitRects[0], 'onBlur')

  // Clicking 4th KPI card (Cache hit rate) navigates to Token view.
  const kpiCards = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-card'))
  assert.equal(kpiCards.length, 4)
  assert.match(h.textOf(kpiCards[1]), /90\.2%/) // 46 / (46 + 5)
  h.click(kpiCards[3])
  await h.flush()
  assert.equal(navButtons()[4].props['aria-pressed'], true)
  const tokenText = h.textOf(h.getDeep())
  assert.match(tokenText, /81\.0%/)
  assert.match(tokenText, /部分数据/)
  assert.match(tokenText, /未归属请求/)
  assert.match(tokenText, /另有 1 笔请求缺少缓存字段/)

  // Switch to Tasks tab, test summary stability, JEV stopped banner, status filter, debounced search, IME, sort, pagination.
  h.click(navButtons()[1])
  await h.flush()
  const taskViewText = h.textOf(h.getDeep())
  assert.match(taskViewText, /包含重试/)
  assert.match(taskViewText, /未知/) // retried: null
  assert.match(taskViewText, /本机 JEV 未运行/) // stopped banner preserved
  assert.doesNotMatch(taskViewText, /sneaky/)

  const statusSel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '任务状态')[0]
  h.change(statusSel, 'failed')
  await h.flush()
  assert.equal(calls.at(-1).status, 'failed')
  assert.equal(calls.at(-1).page, 0)

  // IME composition does not send query until compositionend + debounce.
  const searchInput = () => h.findAll(h.getDeep(), n => n.type === 'input' && n.props.type === 'search')[0]
  const countBeforeSearch = calls.length
  h.fire(searchInput(), 'onCompositionStart')
  h.change(searchInput(), '会话')
  h.fakeTimers.flushAll()
  await h.flush()
  assert.equal(calls.length, countBeforeSearch)
  h.fire(searchInput(), 'onCompositionEnd', { currentTarget: { value: '会话' } })
  assert.equal(calls.length, countBeforeSearch) // waits for debounce timer
  assert.equal(h.fakeTimers.activeCount, 1)
  h.fakeTimers.flushAll()
  await h.flush()
  assert.equal(calls.length, countBeforeSearch + 1)
  assert.equal(calls.at(-1).search, '会话')

  // Summary total (19 matched / 46 completed / 5 failed) remains intact after search.
  assert.match(h.textOf(h.getDeep()), /任务列表 · 19/)
  assert.match(h.textOf(h.getDeep()), /46/)

  // Sort by duration, then paginate to page 1.
  const durSortBtn = h.findAll(h.findAll(h.getDeep(), n => n.type === 'th')[2], b => b.type === 'button')[0]
  h.click(durSortBtn)
  await h.flush()
  assert.equal(calls.at(-1).sort, 'duration')
  assert.equal(calls.at(-1).direction, -1)
  const nextPageBtn = h.findAll(h.getDeep(), n => n.type === 'button' && n.props['aria-label'] === '下一页')[0]
  h.click(nextPageBtn)
  await h.flush()
  assert.equal(calls.at(-1).page, 1)

  // Open task detail from page 1, verify timeline/gap/truncated/0-vs-unknown, then backFromDetail restores exact filter/search/sort/page.
  const firstTaskBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))[0]
  h.click(firstTaskBtn)
  await h.flush()
  assert.equal(calls.at(-1).taskId, 't-1')
  const detailText = h.textOf(h.getDeep())
  assert.match(detailText, /返回任务/)
  assert.match(detailText, /此任务有采集缺口/)
  assert.match(detailText, /时间线事件已截断/)
  assert.match(detailText, /0\.0%/) // explicit read: 0 on validInput: 1000
  assert.match(detailText, /未上报/) // writeRequests: 0
  assert.match(detailText, /失败 1/)
  assert.equal(monitor.backFromDetail(), true)
  assert.equal(navButtons()[1].props['aria-pressed'], true)
  assert.equal(searchInput().props.value, '会话')
  assert.match(h.textOf(h.getDeep()), /第 2 \/ 3 页/)
  assert.equal(monitor.backFromDetail(), false)

  // Project and All-history (days=0) selectors work and clear detail/page.
  const daysSel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '时间范围')[0]
  h.change(daysSel, '0')
  await h.flush()
  assert.equal(calls.at(-1).days, 0)
  assert.equal(calls.at(-1).page, 0)
  const projSel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '项目')[0]
  h.change(projSel, 'proj-a')
  await h.flush()
  assert.equal(calls.at(-1).projectId, 'proj-a')

  // Tools view shows failed column with 0 and 未采集 (missing field on existing record).
  h.click(navButtons()[2])
  await h.flush()
  const toolsText = h.textOf(h.getDeep())
  assert.match(toolsText, /失败次数/)
  assert.match(toolsText, /Shell/)
  assert.match(toolsText, /未采集/)

  // Skills view shows turn share (%).
  h.click(navButtons()[3])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /30\.0%/) // 6 / 20
  assert.match(h.textOf(h.getDeep()), /涉及轮次/)

  // Context view shows 3-zone capacity and over-budget badge.
  h.click(navButtons()[5])
  await h.flush()
  const ctxText = h.textOf(h.getDeep())
  assert.match(ctxText, /已按预算截断/)
  assert.match(ctxText, /偏好与边界/)

  // Health view: attributed gap opens detail, unattributed gap is non-clickable, truncated note visible.
  h.click(navButtons()[6])
  await h.flush()
  const gapBtns = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-gap-row'))
  assert.equal(gapBtns.length, 1)
  const healthText = h.textOf(h.getDeep())
  assert.match(healthText, /未归属事件缺口/)
  assert.match(healthText, /丢失数量未知/)
  assert.match(healthText, /当前展示最近 2 \/ 3 条/)
  h.click(gapBtns[0])
  await h.flush()
  assert.equal(calls.at(-1).taskId, 't-2')
  assert.match(h.textOf(h.getDeep()), /返回采集健康/)
  assert.equal(monitor.backFromDetail(), true)
  assert.equal(navButtons()[6].props['aria-pressed'], true)

  // Missing usage after refresh renders honest unknown card instead of fake zeros.
  payload = makeDashboardPayload({ dashboard: { ...payload.dashboard, usage: null } })
  h.click(navButtons()[4])
  await h.flush()
  const refreshBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('monitor-refresh'))[0]
  h.click(refreshBtn)
  await h.flush()
  assert.equal(calls.at(-1).refresh, true)
  assert.match(h.textOf(h.getDeep()), /尚未采集到当前范围的 Token 用量数据/)

  // English locale smoke check.
  h.syncLocale({ resolvedLocale: 'en' })
  h.click(navButtons()[0])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /Task monitor/)
  assert.deepEqual(navButtons().map(h.textOf), ['Overview', 'Tasks', 'Tools', 'Skills', 'Token', 'Context', 'Health'])

  monitor.show(false)
  assert.equal(h.fakeTimers.activeCount, 0)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})

test('生成式属性测试：随机仪表盘数据无 NaN/越界、竞态乱序与卸载零写入', async () => {
  const rand = seededRand(0x20261231)
  const int = max => Math.floor(rand() * max)

  // Pure calculation & SVG geometry invariants across 120 random payloads.
  for (let i = 0; i < 120; i++) {
    const len = int(32)
    const trend = Array.from({ length: len }, (_, d) => ({
      date: `2026-12-${String((d % 28) + 1).padStart(2, '0')}`,
      total: int(40),
      failed: int(10),
      completed: int(30),
      medianMs: rand() < 0.3 ? null : int(180_000),
      hitRate: rand() < 0.3 ? null : rand(),
    }))
    const geom = buildTrendChartGeometry(trend)
    assert.ok(Number.isFinite(geom.maxY) && geom.maxY >= 4 && geom.maxY % 4 === 0)
    for (const seg of [...geom.totalPaths, ...geom.failedPaths]) {
      assert.doesNotMatch(seg.line, /NaN|Infinity/)
      assert.doesNotMatch(seg.area, /NaN|Infinity/)
    }
    for (const p of geom.points) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.yTotal) && Number.isFinite(p.yFailed))
    }

    const spark = buildSparklineGeometry(trend.map(t => t.medianMs))
    for (const seg of spark.paths) {
      assert.doesNotMatch(seg.line, /NaN|Infinity/)
    }

    const validInput = rand() < 0.25 ? 0 : 1 + int(10_000)
    const read = validInput === 0 || rand() < 0.25 ? null : int(validInput + 1)
    const tok = computeTokenBreakdown({
      input: rand() < 0.2 ? null : validInput + int(500),
      output: rand() < 0.2 ? null : int(2000),
      read,
      write: rand() < 0.4 ? null : int(200),
      validInput,
      validRequests: read === null ? 0 : int(5),
      requests: int(8),
      writeRequests: int(4),
      unknownInput: rand() < 0.3 ? null : int(500),
    })
    if (tok.hitRate !== null) {
      const num = Number.parseFloat(tok.hitRate)
      assert.ok(num >= 0 && num <= 100 && Number.isFinite(num))
    }
    assert.ok(tok.segments.every(s => !/NaN|Infinity/.test(s.dashArray) && Number.isFinite(s.dashOffset)))

    const tools = Array.from({ length: int(8) }, (_, idx) => ({
      name: `tool-${idx}`,
      count: int(20),
      ...(rand() < 0.5 ? {} : { failed: int(5) }),
      timed: int(5),
      total: rand() < 0.4 ? null : int(5000),
      average: rand() < 0.4 ? null : int(1000),
    }))
    const baseMetrics = computeToolDashboardMetrics(tools)
    const filtered = sortDashboardTools(tools, rand() < 0.5 ? '1' : '', 'failed', rand() < 0.5 ? 1 : -1)
    assert.equal(baseMetrics.calls, tools.reduce((s, r) => s + r.count, 0))
    const seenMissing = filtered.findIndex(r => r.failedValue === null)
    if (seenMissing >= 0) assert.ok(filtered.slice(seenMissing).every(r => r.failedValue === null))
  }

  // Stateful race test: overlapping detail/filter/search/back/unmount with random resolution order.
  const h = loadDashboardHarness()
  const pending = []
  let seq = 0
  const monitor = h.mountMonitor(h.pane, {
    callMonitor(input) {
      const deferred = { ...Promise.withResolvers(), id: ++seq, input }
      pending.push(deferred)
      return deferred.promise
    },
    view: () => ({ state: { projects: [{ id: 'p1', name: 'P1' }] } }),
  })

  monitor.show(true)
  pending.shift().resolve(makeDashboardPayload())
  await h.flush()

  const projectSelect = () => h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '项目')[0]
  assert.match(h.textOf(h.getDeep()), /优化监控查询/)
  h.change(projectSelect(), 'p1')
  assert.doesNotMatch(h.textOf(h.getDeep()), /优化监控查询/)
  pending.shift().reject(new Error('new scope unavailable'))
  await h.flush()
  assert.doesNotMatch(h.textOf(h.getDeep()), /优化监控查询/)
  h.change(projectSelect(), '')
  pending.shift().resolve(makeDashboardPayload())
  await h.flush()

  for (let step = 0; step < 60; step++) {
    const op = int(6)
    const nav = h.findAll(h.getDeep(), n => n.type === 'nav')[0]
    const buttons = nav ? h.findAll(nav, b => b.type === 'button') : []
    if (op === 0 && buttons.length) {
      h.click(buttons[int(buttons.length)])
    } else if (op === 1 && buttons[1]) {
      h.click(buttons[1])
      const input = h.findAll(h.getDeep(), n => n.type === 'input' && n.props.type === 'search')[0]
      if (input) h.change(input, 'q' + step)
    } else if (op === 2) {
      h.fakeTimers.flushAll()
    } else if (op === 3) {
      const taskBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))[0]
      if (taskBtn) h.click(taskBtn)
    } else if (op === 4) {
      monitor.backFromDetail()
    } else if (pending.length) {
      const [req] = pending.splice(int(pending.length), 1)
      if (rand() < 0.7) req.resolve(makeDashboardPayload())
      else req.reject(new Error('boom'))
      await h.flush()
    }
  }
  monitor.show(false)
  for (const req of pending) req.resolve(makeDashboardPayload())
  await h.flush()
  assert.equal(h.fakeTimers.activeCount, 0)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})

test('静态约束：i18n 中英键与占位符完全一致、无 useEffect/any/强转逃避、无全局 CSS 冲突', () => {
  const zh = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/zh-CN.json', import.meta.url), 'utf8'))
  const en = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/en.json', import.meta.url), 'utf8'))
  const zhKeys = Object.keys(zh).filter(k => k.startsWith('settings.monitor.')).sort()
  const enKeys = Object.keys(en).filter(k => k.startsWith('settings.monitor.')).sort()
  assert.deepEqual(zhKeys, enKeys)
  const placeholders = text => [...String(text).matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()
  for (const key of zhKeys) {
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `placeholder mismatch for ${key}`)
  }

  for (const rel of ['../monitor.tsx', '../monitor-views.tsx', '../monitor-charts.tsx', '../monitor-icons.tsx', '../algorithms/monitor-dashboard.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /\buseEffect\b|\buseLayoutEffect\b/, rel)
    assert.doesNotMatch(src, /:\s*any\b|\bas\s+(?!const\b)/, rel)
    assert.doesNotMatch(src, /dangerouslySetInnerHTML|innerHTML/, rel)
  }

  const css = readFileSync(new URL('../monitor.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /--prefs-|--pane-bg/)
  assert.doesNotMatch(css, /(^|[,\s{}>~+])\.bar(?=[\s.:,#{>+~]|$)/m)
  assert.match(css, /html\[data-fish=dark\] \.call-monitor/)
  assert.match(css, /prefers-reduced-motion:\s*reduce/)
  assert.match(css, /prefers-reduced-transparency:\s*reduce/)
  assert.match(css, /prefers-contrast:\s*more/)
  const centerWidthMatch = css.match(/\.mon-ring-center\s*\{[^}]*width:\s*(\d+)%/)
  assert.ok(centerWidthMatch && Number(centerWidthMatch[1]) <= 70, 'donut center width must stay inscribed inside ring stroke')
  assert.doesNotMatch(css, /\.mon-ring-center\s*\{[^}]*pointer-events:\s*none/, 'ring center must allow hover for exact value title tooltip')
  assert.doesNotMatch(css, /\.mon-card\s*\{[^}]*min-height:\s*100%/, 'card must not use min-height:100% due to WebKit flex/grid height bug')
  assert.match(css, /:where\(\.call-monitor\.is-dashboard button:not\(\.cf-btn\):not\(\.tool-icon\)\)/, 'dashboard button reset must stay zero-specificity')
  const tablet = css.match(/@container monitor \(max-width: 680px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(tablet, /\.mon-header-filters\s*\{\s*order:\s*3;\s*width:\s*100%;/, 'filters must wrap to second row by 680px')
  assert.match(tablet, /\.call-monitor\.is-dashboard \.mon-nav button svg\s*\{\s*display:\s*none;/, 'nav icons must hide by 680px')
  for (const rel of ['../monitor.tsx', '../monitor-data.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /WithUsageWait|WithUsagePending/, 'remove temporary contract aliases in ' + rel)
  }
})

test('环心大数格式化与精确值回归：MAX_SAFE_INTEGER、进位边界、BigInt 和中英文长度 tier', () => {
  const max = Number.MAX_SAFE_INTEGER
  const cases = [
    [0, '0'],
    [-0, '0'],
    [999, '999'],
    [999.6, '1.0K'],
    [1_000, '1.0K'],
    [1_500, '1.5K'],
    [999_949, '999.9K'],
    [999_950, '1.00M'],
    [2_500_000, '2.50M'],
    [123_456_789, '123.5M'],
    [999_949_999, '999.9M'],
    [999_950_000, '1.00B'],
    [999_950_000_000, '1.00T'],
    [max, '9.01P'],
    [max * 2, '18.01P'],
    [999_950_000_000_000_000, '1.00E'],
    [1e25, '1.0e25'],
    [-1_500, '-1.5K'],
    [null, null],
    [undefined, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
  ]
  for (const [input, expected] of cases) {
    assert.equal(formatCompactNumber(input, 'en'), expected, `formatCompactNumber(${String(input)})`)
    assert.equal(formatCompactNumber(input, 'zh-CN'), expected, `formatCompactNumber zh(${String(input)})`)
  }
  // Historical counterexample: old implementation returned '9007199254.74M' (14 chars), overflowing the ring.
  assert.notEqual(formatCompactNumber(max), '9007199254.74M')
  assert.ok(formatCompactNumber(max).length <= 6)

  // Historical float64 precision loss: max + (max - 1) rounded to ...980 instead of exact ...981.
  assert.equal(formatExactTokenTotal(max, max - 1, 'en'), '18,014,398,509,481,981')
  assert.equal(formatExactTokenTotal(max, max - 1, 'zh-CN'), '18,014,398,509,481,981')
  assert.equal(formatExactTokenTotal(max, null, 'en'), '9,007,199,254,740,991')
  assert.equal(formatExactTokenTotal(null, max, 'zh-CN'), '9,007,199,254,740,991')
  assert.equal(formatExactTokenTotal(null, null, 'en'), null)

  assert.equal(ringValueSizeTier('0'), 'lg')
  assert.equal(ringValueSizeTier('1.5K'), 'lg')
  assert.equal(ringValueSizeTier('未知'), 'lg')
  assert.equal(ringValueSizeTier('9.01P'), 'md')
  assert.equal(ringValueSizeTier('18.01P'), 'md')
  assert.equal(ringValueSizeTier('999.9M'), 'md')
  assert.equal(ringValueSizeTier('Unknown'), 'sm')

  // Verify TokenRing renders compact label AND keeps full exact value accessible in zh-CN & en.
  const h = loadDashboardHarness({ locale: 'zh-CN' })
  const maxUsage = {
    input: max, output: max - 1, read: max, write: 0,
    validInput: max, validRequests: 1, requests: 2, writeRequests: 0, unknownInput: 0,
    providers: [{ name: 'Big', input: max, output: max - 1, read: max, write: 0,
      validInput: max, validRequests: 1, requests: 2, writeRequests: 0, unknownInput: 0 }],
    unassigned: 0, partial: true,
  }
  const partialUsage = { ...maxUsage, output: null }
  const monitor = h.mountMonitor(h.pane, {
    callMonitor: () => Promise.resolve(makeDashboardPayload({
      dashboard: { ...makeDashboardPayload().dashboard, usage: maxUsage },
    })),
    view: () => ({ state: { projects: [] } }),
  })
  monitor.show(true)
  return h.flush().then(async () => {
    const ringValueZh = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-ring-value'))[0]
    assert.ok(ringValueZh)
    assert.equal(ringValueZh.props['data-exact'], '18,014,398,509,481,981')
    assert.match(h.textOf(ringValueZh), /18\.01P/)
    assert.match(h.textOf(ringValueZh), /18,014,398,509,481,981/)
    assert.match(h.textOf(ringValueZh), /部分数据/)
    assert.doesNotMatch(h.textOf(h.getDeep()), /9007199254\.74M/)

    h.syncLocale({ resolvedLocale: 'en' })
    const ringCenterEn = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-ring-center'))[0]
    assert.match(ringCenterEn.props.title, /Exact value: 18,014,398,509,481,981/)
    assert.match(h.textOf(ringCenterEn), /partial/i)
    monitor.show(false)

    // Partial (input present, output null) still shows exact total and partial badge.
    const h2 = loadDashboardHarness({ locale: 'en' })
    const m2 = h2.mountMonitor(h2.pane, {
      callMonitor: () => Promise.resolve(makeDashboardPayload({
        dashboard: { ...makeDashboardPayload().dashboard, usage: partialUsage },
      })),
      view: () => ({ state: { projects: [] } }),
    })
    m2.show(true)
    await h2.flush()
    const ringValPartial = h2.findAll(h2.getDeep(), n => String(n.props.className).includes('mon-ring-value'))[0]
    assert.equal(ringValPartial.props['data-exact'], '9,007,199,254,740,991')
    assert.match(h2.textOf(ringValPartial), /9\.01P/)
    assert.match(h2.textOf(ringValPartial), /partial/i)
    m2.show(false)
  })
})

test('usagePending 增量协议：仅 true 单次 waitForUsage、无轮询、失败保数据、同查询切页延续、竞态隔离', async () => {
  // 1) usagePending false / omitted never trigger waitForUsage.
  for (const flag of [undefined, false]) {
    const h = loadDashboardHarness({ locale: 'zh-CN' })
    const calls = []
    const m = h.mountMonitor(h.pane, {
      callMonitor(input) {
        calls.push(structuredClone(input))
        const p = makeDashboardPayload()
        if (flag !== undefined) p.dashboard.usagePending = flag
        return Promise.resolve(p)
      },
      view: () => ({ state: { projects: [] } }),
    })
    m.show(true)
    await h.flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].waitForUsage, undefined)
    m.show(false)
  }

  // 2) usagePending: true displays real data immediately, sends single { ...input, refresh: false, waitForUsage: true },
  //    continues seamlessly across same-query Overview -> Token tab switch, and updates without flicker.
  {
    const h = loadDashboardHarness({ locale: 'zh-CN' })
    const calls = []
    const waits = []
    const m = h.mountMonitor(h.pane, {
      callMonitor(input) {
        calls.push(structuredClone(input))
        if (input?.waitForUsage) {
          const d = Promise.withResolvers()
          waits.push(d)
          return d.promise
        }
        return Promise.resolve(makeDashboardPayload({
          dashboard: { ...makeDashboardPayload().dashboard, usage: null, usagePending: true },
        }))
      },
      view: () => ({ state: { projects: [{ id: 'p1', name: 'P1' }] } }),
    })
    m.show(true)
    await h.flush()
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], { days: 7 })
    assert.deepEqual(calls[1], { days: 7, refresh: false, waitForUsage: true })
    assert.match(h.textOf(h.getDeep()), /优化监控查询/)
    assert.match(h.textOf(h.getDeep()), /正在更新 Token 用量…/)
    const commitsWhileWaiting = h.metrics.commits

    // Switch Overview -> Token (same query key) keeps the single in-flight wait alive.
    const navButtons = () => h.findAll(h.findAll(h.getDeep(), n => n.type === 'nav')[0], b => b.type === 'button')
    h.click(navButtons()[4])
    assert.equal(calls.length, 2)
    assert.match(h.textOf(h.getDeep()), /正在更新 Token 用量…/)

    const resolved = makeDashboardPayload()
    resolved.dashboard.usagePending = false
    waits.shift().resolve(resolved)
    await h.flush()
    assert.equal(calls.length, 2)
    assert.doesNotMatch(h.textOf(h.getDeep()), /正在更新 Token 用量…/)
    assert.match(h.textOf(h.getDeep()), /81\.0%/)
    assert.ok(h.metrics.commits >= commitsWhileWaiting + 1)

    // 3) Manual refresh while backend returns usagePending: true must still send refresh: false on waitForUsage.
    const refreshBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('monitor-refresh'))[0]
    h.click(refreshBtn)
    await h.flush()
    assert.equal(calls.at(-2).refresh, true)
    assert.equal(calls.at(-1).refresh, false)
    assert.equal(calls.at(-1).waitForUsage, true)

    // 4) No polling: if wait response still returns usagePending: true, do NOT send another wait.
    const stillPending = makeDashboardPayload()
    stillPending.dashboard.usagePending = true
    const callCountBeforeResolve = calls.length
    waits.shift().resolve(stillPending)
    await h.flush()
    assert.equal(calls.length, callCountBeforeResolve)
    assert.match(h.textOf(h.getDeep()), /Token 用量仍在后台更新/)
    assert.doesNotMatch(h.textOf(h.getDeep()), /正在更新 Token 用量…/)
    m.show(false)
  }

  // 5) Wait failure keeps existing useful data and surfaces retryable notice.
  {
    const h = loadDashboardHarness({ locale: 'en' })
    const calls = []
    let failWait = true
    const m = h.mountMonitor(h.pane, {
      callMonitor(input) {
        calls.push(structuredClone(input))
        if (input?.waitForUsage) {
          return failWait ? Promise.reject(new Error('timeout')) : Promise.resolve(makeDashboardPayload())
        }
        return Promise.resolve(makeDashboardPayload({
          dashboard: { ...makeDashboardPayload().dashboard, usagePending: true },
        }))
      },
      view: () => ({ state: { projects: [] } }),
    })
    m.show(true)
    await h.flush()
    assert.equal(calls.length, 2)
    assert.match(h.textOf(h.getDeep()), /Token usage update failed; showing available data/)
    assert.match(h.textOf(h.getDeep()), /优化监控查询/)
    assert.match(h.textOf(h.getDeep()), /81\.0%/)
    failWait = false
    const retryBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-usage-retry'))[0]
    h.click(retryBtn)
    await h.flush()
    assert.equal(calls[2].refresh, true)
    assert.equal(calls[3].refresh, false)
    assert.equal(calls[3].waitForUsage, true)
    assert.doesNotMatch(h.textOf(h.getDeep()), /update failed/)
    m.show(false)
  }

  // 6) Isolation across close, scope change, open detail, and backFromDetail.
  {
    const h = loadDashboardHarness({ locale: 'zh-CN' })
    const pending = []
    const m = h.mountMonitor(h.pane, {
      callMonitor(input) {
        const d = { ...Promise.withResolvers(), input: structuredClone(input) }
        pending.push(d)
        return d.promise
      },
      view: () => ({ state: { projects: [{ id: 'p1', name: 'P1' }] } }),
    })
    const makePending = (title, usagePending = true) => {
      const p = makeDashboardPayload()
      p.dashboard.usagePending = usagePending
      p.dashboard.recent[0].title = title
      p.dashboard.tasks[0].title = title
      return p
    }

    // List wait cancelled when opening detail; late reply must not overwrite detail or restored list.
    m.show(true)
    pending.shift().resolve(makePending('列表真实标题', true))
    await h.flush()
    const staleListWait = pending.shift()
    assert.equal(staleListWait.input.waitForUsage, true)

    const taskBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))[0]
    h.click(taskBtn)
    const detailPrimary = pending.shift()
    const detailRes = makePending('详情标题', true)
    detailRes.dashboard.detail = {
      task: { ...detailRes.dashboard.recent[0], taskId: detailPrimary.input.taskId },
      waitMs: 100, children: 0, events: [], calls: { tools: [], skills: [] }, usage: null, truncated: false,
    }
    detailPrimary.resolve(detailRes)
    await h.flush()
    const detailWait = pending.shift()
    assert.equal(detailWait.input.waitForUsage, true)
    assert.equal(detailWait.input.taskId, detailPrimary.input.taskId)

    // Late list wait arriving during detail view is discarded.
    staleListWait.resolve(makePending('过期列表标题', false))
    await h.flush()
    assert.doesNotMatch(h.textOf(h.getDeep()), /过期列表标题/)

    // Returning from detail cancels detail wait; late detail wait omitting detail or carrying old data is ignored.
    assert.equal(m.backFromDetail(), true)
    detailWait.resolve(makePending('过期详情标题', false))
    await h.flush()
    assert.doesNotMatch(h.textOf(h.getDeep()), /过期详情标题/)
    assert.match(h.textOf(h.getDeep()), /列表真实标题/)

    // Scope change cancels wait.
    const projSel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '项目')[0]
    h.change(projSel, 'p1')
    pending.shift().resolve(makePending('项目一标题', true))
    await h.flush()
    const staleScopeWait = pending.shift()
    h.change(projSel, '')
    pending.shift().resolve(makePending('全部项目标题', false))
    await h.flush()
    staleScopeWait.resolve(makePending('过期项目一标题', false))
    await h.flush()
    assert.doesNotMatch(h.textOf(h.getDeep()), /过期项目一标题/)
    assert.match(h.textOf(h.getDeep()), /全部项目标题/)

    // Close cancels wait and yields zero writes after unmount.
    const daysSel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '时间范围')[0]
    h.change(daysSel, '14')
    pending.shift().resolve(makePending('十四天标题', true))
    await h.flush()
    const waitAfterClose = pending.shift()
    m.show(false)
    const commitsAfterClose = h.metrics.commits
    waitAfterClose.resolve(makePending('关闭后标题', false))
    await h.flush()
    assert.equal(h.metrics.commits, commitsAfterClose)
    assert.equal(h.metrics.writesAfterUnmount, 0)
  }

  // 7) Detail wait missing detail keeps existing detail and shows error notice.
  {
    const h = loadDashboardHarness({ locale: 'zh-CN' })
    const m = h.mountMonitor(h.pane, {
      callMonitor(input) {
        if (input?.waitForUsage) {
          return Promise.resolve(makeDashboardPayload()) // omits dashboard.detail
        }
        const p = makeDashboardPayload()
        p.dashboard.usagePending = true
        if (input?.taskId) {
          p.dashboard.detail = {
            task: { ...p.dashboard.recent[0], taskId: input.taskId, title: '保留详情标题' },
            waitMs: 0, children: 0, events: [], calls: { tools: [], skills: [] }, usage: null, truncated: false,
          }
        }
        return Promise.resolve(p)
      },
      view: () => ({ state: { projects: [] } }),
    })
    m.show(true)
    await h.flush()
    const taskBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))[0]
    h.click(taskBtn)
    await h.flush()
    assert.match(h.textOf(h.getDeep()), /保留详情标题/)
    assert.match(h.textOf(h.getDeep()), /Token 用量更新失败/)
    m.show(false)
  }
})

test('生成式属性回归：大数压缩/精确求和/环图分片/趋势轴不变量与 usagePending 随机竞态', async () => {
  const rand = seededRand(0x9a1f2026)
  const int = max => Math.floor(rand() * max)
  const maxSafe = Number.MAX_SAFE_INTEGER

  // 1) Pure numeric & geometry invariants across 300 seeded cases (including boundary powers of 10).
  const boundaryNums = [
    0, -0, 1, 999, 999.4, 999.5, 1000, 999_949, 999_950, 1_000_000,
    999_994_999, 999_995_000, 1_000_000_000, 999_950_000_000,
    999_950_000_000_000, maxSafe - 1, maxSafe, maxSafe * 2,
    999_950_000_000_000_000, 1e21, 1e30, Number.MAX_VALUE / 4,
  ]
  for (const v of boundaryNums) {
    const out = formatCompactNumber(v, 'en')
    assert.ok(out !== null && !/NaN|Infinity/.test(out))
    assert.doesNotMatch(out, /^1000(?:\.0+)?[KMBTPE]$/)
    if (v >= 0 && v < 1e21) assert.ok(out.length <= 6, `too long for ${v}: ${out}`)
    else assert.ok(out.length <= 7, `too long exp for ${v}: ${out}`)
  }

  let prevMax = 0
  for (const sample of [0, 1, 4, 5, 8, 9, 12, 13, 20, 21, 100, 1000, 1_000_000, maxSafe]) {
    const m = niceAxisMax(sample)
    assert.ok(Number.isFinite(m) && m >= 4 && m >= prevMax && m >= sample)
    prevMax = m
  }
  assert.ok(Number.isFinite(niceAxisMax(Number.MAX_VALUE)))

  for (let i = 0; i < 300; i++) {
    const exp = rand() * 16
    const n = rand() < 0.2 ? maxSafe - int(1000) : Math.floor(Math.pow(10, exp) * rand())
    const compact = formatCompactNumber(n, rand() < 0.5 ? 'zh-CN' : 'en')
    assert.ok(compact !== null && compact.length <= 6, `compact length violated for ${n}: ${compact}`)
    assert.doesNotMatch(compact, /NaN|Infinity|^1000(?:\.0+)?[KMBTPE]$/)

    const a = rand() < 0.35 ? maxSafe - int(5000) : int(1e12)
    const b = rand() < 0.35 ? maxSafe - int(5000) : int(1e12)
    const exact = formatExactTokenTotal(a, b, 'en')
    assert.equal(exact, formatInteger(BigInt(a) + BigInt(b), 'en'))

    const input = rand() < 0.2 ? null : a
    const output = rand() < 0.2 ? null : b
    const validInput = input ?? 0
    const breakdown = computeTokenBreakdown({
      input, output,
      read: rand() < 0.25 ? null : int(Math.max(1, validInput + 1)),
      write: rand() < 0.5 ? null : int(1000),
      validInput,
      validRequests: rand() < 0.3 ? 0 : 1 + int(5),
      requests: 1 + int(10),
      writeRequests: int(4),
      unknownInput: rand() < 0.3 ? null : int(Math.max(1, validInput + 1)),
    })
    assert.equal(breakdown.totalPartial, (input === null) !== (output === null))
    if (breakdown.segments.length > 0) {
      const fracSum = breakdown.segments.reduce((s, seg) => s + seg.fraction, 0)
      assert.ok(Math.abs(fracSum - 100) < 1e-6, `fraction sum ${fracSum}`)
    }

    const hugeTrend = Array.from({ length: 1 + int(20) }, (_, d) => ({
      date: `2026-12-${String((d % 28) + 1).padStart(2, '0')}`,
      total: rand() < 0.2 ? maxSafe : int(1e9),
      failed: int(1e5),
      completed: int(1e5),
      medianMs: null,
      hitRate: null,
    }))
    const tg = buildTrendChartGeometry(hugeTrend)
    assert.ok(tg.plotLeft >= 48)
    for (const tick of tg.ticks) {
      const tickLabel = formatCompactNumber(tick.value, 'en')
      assert.ok(tickLabel !== null && tickLabel.length <= 6, `tick label overflow: ${tickLabel}`)
    }
  }

  // Overflow guard when extreme slices exceed Number.MAX_VALUE when summed directly.
  const extremeBreakdown = computeTokenBreakdown({
    input: Number.MAX_VALUE / 2, output: Number.MAX_VALUE / 2,
    read: Number.MAX_VALUE / 2, write: 0, validInput: Number.MAX_VALUE / 2,
    validRequests: 1, requests: 1, writeRequests: 0, unknownInput: Number.MAX_VALUE / 2,
  })
  assert.ok(extremeBreakdown.segments.every(s => Number.isFinite(s.fraction) && Number.isFinite(s.dashOffset)))

  // 2) Stateful fuzz test: invariants on waitForUsage protocol across 100 random overlapping ops.
  const h = loadDashboardHarness({ locale: 'zh-CN' })
  let open = false
  const inflight = []
  let primarySinceWait = 0
  let waitsTotal = 0
  const m = h.mountMonitor(h.pane, {
    callMonitor(input) {
      assert.equal(open, true, 'must never issue request while monitor is closed')
      if (input?.waitForUsage) {
        assert.equal(input.refresh, false, 'waitForUsage must force refresh: false')
        assert.ok(primarySinceWait > 0, 'at most one waitForUsage per primary response')
        primarySinceWait = 0
        waitsTotal++
      }
      const d = { ...Promise.withResolvers(), input: structuredClone(input) }
      inflight.push(d)
      return d.promise
    },
    view: () => ({ state: { projects: [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }] } }),
  })
  open = true
  m.show(true)
  for (let step = 0; step < 100; step++) {
    const op = int(8)
    const nav = h.findAll(h.getDeep(), n => n.type === 'nav')[0]
    const buttons = nav ? h.findAll(nav, b => b.type === 'button') : []
    if (op === 0 && inflight.length) {
      const [req] = inflight.splice(int(inflight.length), 1)
      if (rand() < 0.75) {
        const p = makeDashboardPayload()
        p.dashboard.usagePending = rand() < 0.5
        if (req.input?.taskId && rand() < 0.8) {
          p.dashboard.detail = {
            task: { ...p.dashboard.recent[0], taskId: req.input.taskId },
            waitMs: 10, children: 0, events: [], calls: { tools: [], skills: [] }, usage: null, truncated: false,
          }
        }
        if (!req.input?.waitForUsage && p.dashboard.usagePending) primarySinceWait = 1
        req.resolve(p)
      } else {
        req.reject(new Error('fuzz fail'))
      }
      await h.flush()
    } else if (op === 1 && buttons.length) {
      h.click(buttons[int(buttons.length)])
    } else if (op === 2) {
      const sel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '项目')[0]
      if (sel) h.change(sel, ['', 'p1', 'p2'][int(3)])
    } else if (op === 3) {
      const sel = h.findAll(h.getDeep(), n => n.type === 'select' && n.props['aria-label'] === '时间范围')[0]
      if (sel) h.change(sel, ['7', '14', '30', '0'][int(4)])
    } else if (op === 4) {
      const refreshBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('monitor-refresh'))[0]
      if (refreshBtn && !refreshBtn.props.disabled) h.click(refreshBtn)
    } else if (op === 5) {
      const taskBtn = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))[0]
      if (taskBtn) h.click(taskBtn)
    } else if (op === 6) {
      m.backFromDetail()
    } else {
      h.fakeTimers.flushAll()
    }
  }
  open = false
  m.show(false)
  for (const req of inflight) req.resolve(makeDashboardPayload())
  await h.flush()
  assert.ok(waitsTotal >= 0)
  assert.equal(h.fakeTimers.activeCount, 0)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})

test('缺失原因语义区分：暂无数据/未采集/未关联/不支持/待更新/无效分母/显式零/真实未知（中英文与全视图）', async () => {
  const baseTask = {
    taskId: 't-agy', projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T09:00:00Z', relation: 'new',
    title: 'AGY 任务', status: 'completed', startedAt: '2026-12-31T08:59:00Z', durationMs: 0,
    tools: 0, tokens: null, retries: 0, verified: null, gap: false,
  }

  // 1) Pure reason-resolver invariants including invalid external values.
  assert.equal(parseTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'no-data' }), 'no-data')
  assert.equal(parseTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unlinked' }), 'unlinked')
  assert.equal(parseTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unreported' }), 'unreported')
  assert.equal(parseTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unsupported' }), undefined)
  assert.equal(parseTaskTokenMissingReason(baseTask), undefined)

  assert.equal(resolveTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unlinked' }, { usagePending: true, scopeHasUsage: true }), 'pending')
  assert.equal(resolveTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unlinked' }, { usagePending: false, scopeHasUsage: false }), 'unlinked')
  assert.equal(resolveTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unreported' }, { scopeHasUsage: true }), 'unreported')
  assert.equal(resolveTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'no-data' }, { scopeHasUsage: true }), 'no-data')
  assert.equal(resolveTaskTokenMissingReason(baseTask, { scopeHasUsage: false }), 'no-data')
  assert.equal(resolveTaskTokenMissingReason(baseTask, { scopeHasUsage: true }), 'unknown')
  assert.equal(resolveTaskTokenMissingReason({ ...baseTask, tokenMissingReason: 'unsupported' }, { scopeHasUsage: true }), 'unknown')

  const agyUsage = {
    input: null, output: null, read: null, write: null,
    validInput: 0, validRequests: 0, requests: 3, writeRequests: 0, unknownInput: null,
    providers: [{
      name: 'Antigravity', input: null, output: null, read: null, write: null,
      validInput: 0, validRequests: 0, requests: 3, writeRequests: 0, unknownInput: null,
    }],
    unassigned: 3, partial: true,
  }
  const zeroDenomUsage = {
    input: 0, output: 0, read: 0, write: 0,
    validInput: 0, validRequests: 0, requests: 1, writeRequests: 1, unknownInput: 0,
    providers: [{
      name: 'ZeroDenom', input: 0, output: 0, read: 0, write: 0,
      validInput: 0, validRequests: 0, requests: 1, writeRequests: 1, unknownInput: 0,
    }],
    unassigned: 0, partial: false,
  }
  const zeroReqUsage = {
    input: null, output: null, read: null, write: null,
    validInput: 0, validRequests: 0, requests: 0, writeRequests: 0, unknownInput: null,
    providers: [], unassigned: 0, partial: false,
  }
  const missingReadOnZeroInput = {
    input: 0, output: 10, read: null, write: null,
    validInput: 0, validRequests: 0, requests: 1, writeRequests: 0, unknownInput: 0,
  }

  assert.equal(resolveUsageMissingReason(null, true), 'pending')
  assert.equal(resolveUsageMissingReason(null, false), 'no-data')
  assert.equal(resolveUsageMissingReason(zeroReqUsage, false), 'no-data')
  assert.equal(resolveUsageMissingReason(agyUsage, false), 'unreported')

  assert.equal(resolveTokenHitRateReason(null, true), 'pending')
  assert.equal(resolveTokenHitRateReason(zeroReqUsage, false), 'no-data')
  assert.equal(resolveTokenHitRateReason(agyUsage, false), 'unreported')
  assert.equal(resolveTokenHitRateReason(missingReadOnZeroInput, false), 'unreported')
  assert.equal(resolveTokenHitRateReason(zeroDenomUsage, false), 'invalid-denominator')
  assert.deepEqual(resolveTokenCacheReadState(zeroDenomUsage, false), { explicitZero: 0 })
  assert.deepEqual(resolveTokenCacheReadState(agyUsage, false), { reason: 'unreported' })
  assert.deepEqual(resolveTokenCacheReadState(zeroReqUsage, false), { reason: 'no-data' })
  assert.deepEqual(resolveTokenCacheReadState(agyUsage, true), { reason: 'pending' })
  assert.equal(resolveCoverageMissingReason(zeroReqUsage, false), 'no-data')
  assert.equal(resolveCoverageMissingReason(zeroReqUsage, true), 'pending')
  assert.equal(resolveSummaryRateReason(0, 0, 0), 'no-data')
  assert.equal(resolveSummaryRateReason(0, 0, 2), 'invalid-denominator')
  assert.equal(resolveSummaryDurationReason(0, 0, 0), 'no-data')
  assert.equal(resolveSummaryDurationReason(0, 0, 2), 'invalid-denominator')
  assert.equal(resolveSummaryDurationReason(1, 0, 1), 'unreported')

  // 2) AGY-like payload (records exist, token fields missing) never shows Unknown or Unsupported for tokens.
  const agyTasks = [
    { ...baseTask, taskId: 't-unreported', title: '字段缺失任务', tokenMissingReason: 'unreported' },
    { ...baseTask, taskId: 't-unlinked', title: '未关联任务', tokenMissingReason: 'unlinked' },
    { ...baseTask, taskId: 't-nodata', title: '无样本任务', tokenMissingReason: 'no-data' },
    { ...baseTask, taskId: 't-ambiguous', title: '原因未知任务', status: 'unknown', retries: null },
  ]
  const detailById = {
    't-unreported': {
      task: agyTasks[0], waitMs: 0, children: 0, events: [],
      calls: { tools: [], skills: [] }, usage: agyUsage, truncated: false,
    },
    't-unlinked': {
      task: agyTasks[1], waitMs: 0, children: 0, events: [],
      calls: { tools: [], skills: [] }, usage: null, truncated: false,
    },
    't-nodata': {
      task: agyTasks[2], waitMs: 0, children: 0, events: [],
      calls: { tools: [], skills: [] }, usage: null, truncated: false,
    },
    't-ambiguous': {
      task: agyTasks[3], waitMs: 0, children: 0, events: [],
      calls: { tools: [], skills: [] }, usage: null, truncated: false,
    },
  }
  const makeAgyPayload = (overrides = {}) => makeDashboardPayload({
    tools: [],
    context: {
      budgetChars: 4000, turns: 1, injectedTurns: 1, totalInjectedChars: 100,
      averageInjectedChars: null, maxInjectedChars: 100,
      blocks: [
        { name: 'residentMemory', count: 0, totalChars: 0, averageChars: null, maxChars: 0 },
        { name: 'otherTools', count: 1, totalChars: 100, averageChars: null, maxChars: 100 },
      ],
      projects: [],
    },
    dashboard: {
      ...makeDashboardPayload().dashboard,
      summary: {
        total: 4, completed: 3, failed: 0, retried: null, verified: null,
        medianMs: null, p95Ms: null, skillTurns: 0, turns: 0,
      },
      recent: agyTasks,
      tasks: agyTasks,
      matched: 4,
      usage: agyUsage,
      health: {
        queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100,
        affectedTasks: 0, gapCount: 1,
        gaps: [{ at: '2026-12-31T09:00:00Z', reason: 'unknown', count: null }],
      },
      ...(overrides.dashboard ?? {}),
    },
    ...(overrides.root ?? {}),
  })

  const h = loadDashboardHarness({ locale: 'zh-CN' })
  let currentPayload = makeAgyPayload()
  const m = h.mountMonitor(h.pane, {
    callMonitor(input) {
      if (input?.taskId) {
        return Promise.resolve(makeAgyPayload({
          dashboard: { ...currentPayload.dashboard, detail: detailById[input.taskId] },
        }))
      }
      return Promise.resolve(currentPayload)
    },
    view: () => ({ state: { projects: [{ id: 'proj-a', name: 'AGY' }] } }),
  })
  m.show(true)
  await h.flush()

  const navButtons = () => h.findAll(h.findAll(h.getDeep(), n => n.type === 'nav')[0], b => b.type === 'button')
  const overviewCards = h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-card'))
  assert.match(h.textOf(overviewCards[2]), /未采集/) // medianMs null with completed > 0
  assert.match(h.textOf(overviewCards[3]), /未采集/) // hitRate null with requests: 3
  assert.doesNotMatch(h.textOf(overviewCards[3]), /未知|不支持/)
  const ringCenterZh = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-ring-value'))[0]
  assert.match(h.textOf(ringCenterZh), /未采集/)
  assert.match(String(ringCenterZh.props.className), /is-reason/)
  const overviewRows = h.findAll(h.getDeep(), n => n.type === 'tr' && String(n.props.className).includes('mon-click'))
  assert.match(h.textOf(overviewRows[0]), /未采集/)
  assert.match(h.textOf(overviewRows[1]), /未关联/)
  assert.match(h.textOf(overviewRows[2]), /暂无数据/)
  assert.match(h.textOf(overviewRows[3]), /未知/) // ambiguous status & missing reason preserved

  // Tasks tab: verified: null => 不支持; retried: null => 未知.
  h.click(navButtons()[1])
  await h.flush()
  const taskStats = h.kidsOf(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-stats'))[0])
  assert.match(h.textOf(taskStats[2]), /未知/)
  assert.match(h.textOf(taskStats[3]), /不支持/)

  // Open AGY task detail with usage records but null fields => 未采集 + 验收暂不支持 + 0 ms preserved.
  const taskBtns = () => h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))
  h.click(taskBtns()[0])
  await h.flush()
  const unreportedDetail = h.textOf(h.getDeep())
  assert.match(unreportedDetail, /验收暂不支持/)
  assert.match(unreportedDetail, /0 ms/)
  assert.match(unreportedDetail, /未采集/)
  assert.match(unreportedDetail, /未上报/) // writeRequests: 0 with requests: 3
  const detailUsageValues = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-bt mon-item'))
    .map(row => h.textOf(h.kidsOf(row).at(-1)))
  assert.deepEqual(detailUsageValues, ['未采集', '未采集', '未采集', '未上报', '未采集', '0 / 3', '未采集'])
  m.backFromDetail()

  // Open unlinked task detail => 未关联 badge + explanation.
  h.click(taskBtns()[1])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /未关联/)
  assert.match(h.textOf(h.getDeep()), /该任务没有可证实的请求用量关联/)
  m.backFromDetail()

  // Open no-data task detail => 暂无数据 badge + explanation.
  h.click(taskBtns()[2])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /暂无数据/)
  assert.match(h.textOf(h.getDeep()), /当前范围暂无请求用量样本/)
  m.backFromDetail()

  // Open ambiguous task detail => genuine 未知 status, 未知 retries, 未知 missing usage reason.
  h.click(taskBtns()[3])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /当前无法确认该任务缺少请求用量的原因/)
  m.backFromDetail()

  // Token tab: AGY provider shows 未采集 (never 未知 / 不支持).
  h.click(navButtons()[4])
  await h.flush()
  const agyTokenText = h.textOf(h.getDeep())
  assert.match(agyTokenText, /Antigravity/)
  assert.match(agyTokenText, /未采集/)
  const agyTokenVals = [
    h.textOf(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-big'))[0]),
    ...h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-bt mon-item')).map(row => h.textOf(h.kidsOf(row).at(-1))),
    ...h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-ring-rows'))
      .flatMap(el => h.findAll(el, node => node.type === 'b').map(b => h.textOf(h.kidsOf(b)[0]))),
    ...(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-provider-table'))[0]
      ? h.findAll(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-provider-table'))[0], el => el.type === 'td').map(h.textOf)
      : []),
  ]
  for (const val of agyTokenVals) {
    assert.doesNotMatch(val, /未知|不支持/)
  }

  // Tools tab with tools: [] => 暂无数据 for total/average, 0 for failures.
  h.click(navButtons()[2])
  await h.flush()
  const emptyToolsStats = h.kidsOf(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-stats'))[0])
  assert.match(h.textOf(emptyToolsStats[1]), /暂无数据/)
  assert.match(h.textOf(emptyToolsStats[2]), /暂无数据/)
  assert.match(h.textOf(emptyToolsStats[3]), /0/)

  // Skills tab with totalTurns: 0 => invalid denominator renders '—'.
  h.click(navButtons()[3])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /—/)

  // Context tab: count=0 avg=null => 暂无数据; count=1 avg=null => 未采集.
  h.click(navButtons()[5])
  await h.flush()
  const ctxText = h.textOf(h.getDeep())
  assert.match(ctxText, /暂无数据/)
  assert.match(ctxText, /未采集/)

  // Health tab preserves true unknown gap reason and unknown loss count.
  h.click(navButtons()[6])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /未知原因/)
  assert.match(h.textOf(h.getDeep()), /丢失数量未知/)

  // English locale check for all new labels.
  h.syncLocale({ resolvedLocale: 'en' })
  h.click(navButtons()[0])
  await h.flush()
  const enOverview = h.textOf(h.getDeep())
  assert.match(enOverview, /Not captured/)
  assert.match(enOverview, /Unlinked/)
  assert.match(enOverview, /No data/)
  assert.match(enOverview, /Unknown/)
  h.click(navButtons()[1])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /Unsupported/)
  h.click(taskBtns()[0])
  await h.flush()
  assert.match(h.textOf(h.getDeep()), /Verification unsupported/)
  m.show(false)

  // 3) Invalid denominator (explicit zero input/read, no missing fields) renders '—' and keeps explicit 0 counts.
  const hZero = loadDashboardHarness({ locale: 'zh-CN' })
  const mZero = hZero.mountMonitor(hZero.pane, {
    callMonitor: () => Promise.resolve(makeDashboardPayload({
      dashboard: {
        ...makeDashboardPayload().dashboard,
        summary: {
          total: 2, completed: 0, failed: 0, retried: 0, verified: 0,
          medianMs: null, p95Ms: null, skillTurns: 0, turns: 0,
        },
        usage: zeroDenomUsage,
      },
    })),
    view: () => ({ state: { projects: [] } }),
  })
  mZero.show(true)
  await hZero.flush()
  const zeroCards = hZero.findAll(hZero.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-card'))
  assert.match(hZero.textOf(zeroCards[1]), /—/)
  assert.match(hZero.textOf(zeroCards[3]), /—/)
  assert.doesNotMatch(hZero.textOf(zeroCards[3]), /0\.0%|未采集|未知/)
  const zeroRing = hZero.findAll(hZero.getDeep(), n => String(n.props.className).includes('mon-ring-value'))[0]
  assert.match(hZero.textOf(zeroRing), /0/)
  assert.doesNotMatch(String(zeroRing.props.className), /is-reason/)
  const zNav = () => hZero.findAll(hZero.findAll(hZero.getDeep(), n => n.type === 'nav')[0], b => b.type === 'button')
  hZero.click(zNav()[1])
  await hZero.flush()
  const zStats = hZero.kidsOf(hZero.findAll(hZero.getDeep(), n => String(n.props.className).includes('mon-stats'))[0])
  assert.match(hZero.textOf(zStats[3]), /0/) // explicit verified: 0 preserved
  assert.doesNotMatch(hZero.textOf(zStats[3]), /不支持/)
  hZero.click(zNav()[4])
  await hZero.flush()
  const zTokenBig = hZero.findAll(hZero.getDeep(), n => String(n.props.className).includes('mon-big'))[0]
  assert.equal(hZero.textOf(zTokenBig), '—')
  assert.equal(zTokenBig.props.title, '有效分母为 0，无法计算')
  mZero.show(false)

  // 4) usagePending: true shows 待更新 / Pending on null metrics without masking known numbers.
  const hPend = loadDashboardHarness({ locale: 'en' })
  const pendingReq = Promise.withResolvers()
  const mPend = hPend.mountMonitor(hPend.pane, {
    callMonitor(input) {
      if (input?.waitForUsage) return pendingReq.promise
      return Promise.resolve(makeDashboardPayload({
        dashboard: {
          ...makeDashboardPayload().dashboard,
          usage: null,
          usagePending: true,
          recent: [
            { ...baseTask, taskId: 't-p-null', title: 'Pending null', tokens: null, tokenMissingReason: 'unlinked' },
            { ...baseTask, taskId: 't-p-zero', title: 'Pending zero', tokens: 0 },
          ],
        },
      }))
    },
    view: () => ({ state: { projects: [] } }),
  })
  mPend.show(true)
  await hPend.flush()
  const pendCards = hPend.findAll(hPend.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-card'))
  assert.match(hPend.textOf(pendCards[3]), /Pending/)
  assert.match(hPend.textOf(pendCards[3]), /Updating usage/)
  const pendRows = hPend.findAll(hPend.getDeep(), n => n.type === 'tr' && String(n.props.className).includes('mon-click'))
  assert.equal(hPend.textOf(hPend.kidsOf(pendRows[0])[4]), 'Pending')
  assert.equal(hPend.textOf(hPend.kidsOf(pendRows[1])[4]), '0')
  mPend.show(false)
})

test('任务标题统一展示（中英文）：新名与悬浮短号、旧版 #短号/空标题兜底、同名不同 ID、JEV 兼容、转义与长标题', async () => {
  const longReadable = '实现监控任务可读名称统一展示并保持长标题单行省略不破坏表格与详情布局'.repeat(4)
  const xssTitle = '<script>alert(1)</script><img src=x onerror=alert(2)> & "quoted"'
  const zhTimeRe = /^任务 · \d{2}\/\d{2} \d{2}:\d{2}$/
  const enTimeRe = /^Task · \d{2}\/\d{2},? \d{2}:\d{2}$/

  // Pure title rules.
  assert.equal(resolveReadableTaskTitle('  优化监控查询  ', 't-1'), '优化监控查询')
  assert.equal(resolveReadableTaskTitle('#12345678 修复登录页白屏', '12345678-aaaa'), '#12345678 修复登录页白屏')
  assert.equal(resolveReadableTaskTitle('#abcdef', 't-1'), '#abcdef')
  assert.equal(resolveReadableTaskTitle(longReadable, 't-long'), longReadable)
  assert.equal(resolveReadableTaskTitle(xssTitle, 't-xss'), xssTitle)
  for (const [raw, id] of [
    ['', 't-1'], ['   ', 't-1'], [null, 't-1'], [undefined, 't-1'],
    ['#a1b2c3d4', 'a1b2c3d4-1111'], ['  #ABCDEF12  ', 'other'],
    ['#task-alp', 'task-alpha-9999'], ['#TASK-123', 'task-12345'],
    ['#t-1', 't-1'], ['t-1', 't-1'], ['12345678…', '12345678-90ab-cdef'],
  ]) {
    assert.equal(resolveReadableTaskTitle(raw, id), null)
  }
  assert.deepEqual(
    resolveTaskDisplayInfo({ taskId: 'abc12345-6789-0000', title: '#abc12345', timestamp: '12/31 09:58', fallbackLabel: '任务', includeShortIdInTooltip: true }),
    { title: '任务 · 12/31 09:58', tooltip: '#abc12345…', hasReadableTitle: false, shortId: 'abc12345…' },
  )
  assert.deepEqual(
    resolveTaskDisplayInfo({ taskId: 'abc12345-6789-0000', title: '', timestamp: '—', fallbackLabel: 'Task' }),
    { title: 'Task', tooltip: undefined, hasReadableTitle: false, shortId: 'abc12345…' },
  )
  assert.deepEqual(
    resolveTaskDisplayInfo({ taskId: undefined, title: '#deadbeef', timestamp: '12/31 09:10', fallbackLabel: '任务', unattributedLabel: '未归属事件缺口', includeShortIdInTooltip: true }),
    { title: '未归属事件缺口', tooltip: undefined, hasReadableTitle: false, shortId: '' },
  )

  const base = makeDashboardPayload()
  const dupIdA = 'dup-alpha-11111111'
  const dupIdB = 'dup-beta-22222222'
  const legacyId = 'a1b2c3d4-9999-8888-7777-666655554444'
  const emptyId = 'empty-id-00000000'
  const longId = 'long-id-1234567890'
  const xssId = 'xss-id-1234567890'
  const allTasks = [
    { ...base.dashboard.recent[0], taskId: dupIdA, projectId: 'proj-a', title: '修复登录' },
    { ...base.dashboard.recent[0], taskId: dupIdB, projectId: 'proj-a', title: '修复登录' },
    { ...base.dashboard.recent[1], taskId: legacyId, projectId: 'proj-b', title: '#a1b2c3d4' },
    { ...base.dashboard.recent[2], taskId: emptyId, projectId: 'proj-a', title: '   ' },
    { ...base.dashboard.recent[3], taskId: longId, projectId: 'proj-a', title: longReadable },
    { ...base.dashboard.recent[3], taskId: xssId, projectId: 'proj-a', title: xssTitle },
  ]
  const jevWithTitles = {
    status: 'ready', pending: 0,
    tasks: [
      { taskId: dupIdA, projectId: 'proj-a', turns: 2, updatedAt: '2026-12-31T10:00:00Z', relation: 'new', title: '修复登录' },
      { taskId: dupIdB, projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T09:45:00Z', relation: 'continue', title: '修复登录' },
      { taskId: legacyId, projectId: 'proj-b', turns: 3, updatedAt: '2026-12-31T09:30:00Z', relation: 'rework', title: '#a1b2c3d4' },
      { taskId: xssId, projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T08:25:00Z', relation: 'review', title: xssTitle },
      { taskId: longId, projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T08:45:00Z', relation: 'refine', title: longReadable },
    ],
  }
  const jevLegacyOnly = {
    status: 'ready', pending: 0,
    tasks: [
      { taskId: legacyId, projectId: 'proj-b', turns: 2, updatedAt: '2026-12-31T09:30:00Z', relation: 'continue' },
      { taskId: 'short-id', projectId: 'proj-a', turns: 1, updatedAt: '2026-12-31T09:05:00Z', relation: 'new', title: '#deadbeef' },
    ],
  }

  let currentJev = jevWithTitles
  const calls = []
  const h = loadDashboardHarness({ locale: 'zh-CN' })
  const makePayload = () => makeDashboardPayload({
    taskAnalysis: currentJev,
    dashboard: {
      ...base.dashboard,
      recent: allTasks.slice(0, 4),
      tasks: allTasks,
      matched: allTasks.length,
      pageSize: 8,
      health: {
        ...base.dashboard.health,
        affectedTasks: 3, gapCount: 4,
        gaps: [
          { at: '2026-12-31T09:25:00Z', reason: 'overflow', count: 2, projectId: 'proj-b', taskId: dupIdA, title: '修复登录' },
          { at: '2026-12-31T09:20:00Z', reason: 'write-failed', count: 1, projectId: 'proj-b', taskId: legacyId, title: '#a1b2c3d4' },
          { at: '2026-12-31T09:15:00Z', reason: 'overflow', count: 1, projectId: 'proj-a', taskId: xssId, title: xssTitle },
          { at: '2026-12-31T09:10:00Z', reason: 'unknown', count: null, title: '#deadbeef' },
        ],
      },
    },
  })
  const monitor = h.mountMonitor(h.pane, {
    callMonitor(input) {
      calls.push(structuredClone(input))
      const payload = makePayload()
      if (input?.taskId) {
        payload.dashboard.detail = {
          task: allTasks.find(t => t.taskId === input.taskId) ?? allTasks[0],
          waitMs: 0, children: 0, events: [], calls: { tools: [], skills: [] }, usage: null, truncated: false,
        }
      }
      return Promise.resolve(payload)
    },
    view: () => ({ state: { projects: [{ id: 'proj-a', name: 'ChonkyFish' }, { id: 'proj-b', name: 'Workbench' }] } }),
  })
  const navButtons = () => h.findAll(h.findAll(h.getDeep(), n => n.type === 'nav')[0], b => b.type === 'button')
  const taskBtns = () => h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('mon-task-btn'))
  const detailTitle = () => h.findAll(h.getDeep(), n => n.type === 'h2' && String(n.props.className).includes('mon-detail-title'))[0]
  const detailRef = () => h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-detail-ref'))[0]
  const noInjectedHtml = root => assert.equal(h.findAll(root, n => n.type === 'script' || n.type === 'img').length, 0)

  // Overview (zh-CN): readable name + hover short ID, legacy/empty fallback, no inline #shortId clutter.
  monitor.show(true)
  await h.flush()
  const ovBtns = taskBtns()
  assert.equal(ovBtns[0].props.title, '修复登录 (#dup-alph…)')
  assert.equal(ovBtns[1].props.title, '修复登录 (#dup-beta…)')
  assert.match(h.textOf(ovBtns[2]), zhTimeRe)
  assert.equal(ovBtns[2].props.title, '#a1b2c3d4…')
  assert.match(h.textOf(ovBtns[3]), zhTimeRe)
  assert.equal(ovBtns[3].props.title, '#empty-id…')
  assert.equal(h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-task-id')).length, 0)

  // Tasks list + JEV table (zh-CN): same-name click, long hover, XSS escape, mixed legacy fallback.
  h.click(navButtons()[1])
  await h.flush()
  const listBtns = taskBtns()
  assert.equal(listBtns[4].props.title, `${longReadable} (#long-id-…)`)
  assert.equal(h.textOf(listBtns[5]), xssTitle)
  assert.equal(listBtns[5].props.title, `${xssTitle} (#xss-id-1…)`)
  noInjectedHtml(h.getDeep())

  const jevZh = h.findAll(h.getDeep(), n => n.type === 'table' && String(n.props.className).includes('is-tasks'))[0]
  assert.equal(h.textOf(h.findAll(jevZh, n => n.type === 'th')[1]), '任务名称')
  const jevTitlesZh = h.findAll(jevZh, n => String(n.props.className).includes('mon-jev-task-title'))
  assert.equal(jevTitlesZh[0].props.title, '修复登录 (#dup-alph…)')
  assert.equal(jevTitlesZh[1].props.title, '修复登录 (#dup-beta…)')
  assert.match(h.textOf(jevTitlesZh[2]), zhTimeRe)
  assert.equal(jevTitlesZh[2].props.title, '#a1b2c3d4…')
  assert.equal(h.textOf(jevTitlesZh[3]), xssTitle)
  assert.equal(jevTitlesZh[4].props.title, `${longReadable} (#long-id-…)`)

  // Detail (zh-CN): short ID only in auxiliary header ref (no full-ID hover), no redundant h2 tooltip, legacy fallback, XSS escape.
  h.click(listBtns[1])
  await h.flush()
  assert.equal(calls.at(-1).taskId, dupIdB)
  assert.equal(h.textOf(detailTitle()), '修复登录')
  assert.equal(detailTitle().props.title, undefined)
  assert.equal(detailRef().props.title, undefined)
  assert.match(h.textOf(detailRef()), /^任务 #dup-beta/)
  monitor.backFromDetail()
  h.click(taskBtns()[2])
  await h.flush()
  assert.match(h.textOf(detailTitle()), zhTimeRe)
  assert.equal(detailTitle().props.title, undefined)
  monitor.backFromDetail()
  h.click(taskBtns()[5])
  await h.flush()
  assert.equal(h.textOf(detailTitle()), xssTitle)
  noInjectedHtml(h.getDeep())
  monitor.backFromDetail()

  // Health gaps (zh-CN): hover short ID, no inline #shortId, unattributed gap has no redundant tooltip.
  h.click(navButtons()[6])
  await h.flush()
  const gapsZh = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-gap-row'))
  assert.equal(h.findAll(gapsZh[0], n => n.type === 'b')[0].props.title, '修复登录 (#dup-alph…)')
  assert.match(h.textOf(h.findAll(gapsZh[1], n => n.type === 'b')[0]), zhTimeRe)
  assert.equal(h.findAll(gapsZh[1], n => n.type === 'b')[0].props.title, '#a1b2c3d4…')
  assert.equal(h.textOf(h.findAll(gapsZh[2], n => n.type === 'b')[0]), xssTitle)
  assert.equal(h.textOf(h.findAll(gapsZh[3], n => n.type === 'b')[0]), '未归属事件缺口')
  assert.equal(h.findAll(gapsZh[3], n => n.type === 'b')[0].props.title, undefined)
  noInjectedHtml(h.getDeep())
  h.click(gapsZh[1])
  await h.flush()
  assert.equal(calls.at(-1).taskId, legacyId)
  monitor.backFromDetail()

  // English checks + legacy-only JEV ID column (embedded).
  h.syncLocale({ resolvedLocale: 'en' })
  h.click(navButtons()[1])
  await h.flush()
  assert.match(h.textOf(taskBtns()[2]), enTimeRe)
  const jevEn = h.findAll(h.getDeep(), n => n.type === 'table' && String(n.props.className).includes('is-tasks'))[0]
  assert.equal(h.textOf(h.findAll(jevEn, n => n.type === 'th')[1]), 'Task')
  assert.match(h.textOf(h.findAll(jevEn, n => String(n.props.className).includes('mon-jev-task-title'))[2]), enTimeRe)
  h.click(taskBtns()[2])
  await h.flush()
  assert.match(h.textOf(detailTitle()), enTimeRe)
  assert.match(h.textOf(detailRef()), /^Task #a1b2c3d4/)
  monitor.backFromDetail()
  h.click(navButtons()[6])
  await h.flush()
  const gapsEn = h.findAll(h.getDeep(), n => String(n.props.className).includes('mon-gap-row'))
  assert.match(h.textOf(h.findAll(gapsEn[1], n => n.type === 'b')[0]), enTimeRe)
  assert.equal(h.textOf(h.findAll(gapsEn[3], n => n.type === 'b')[0]), 'Unattributed event gap')

  currentJev = jevLegacyOnly
  h.click(h.findAll(h.getDeep(), n => n.type === 'button' && String(n.props.className).includes('monitor-refresh'))[0])
  await h.flush()
  h.click(navButtons()[1])
  await h.flush()
  const jevLegacyEn = h.findAll(h.getDeep(), n => n.type === 'table' && String(n.props.className).includes('is-tasks'))[0]
  assert.equal(h.textOf(h.findAll(jevLegacyEn, n => n.type === 'th')[1]), 'Task ID')
  const legacyCells = h.findAll(jevLegacyEn, n => n.type === 'td' && String(n.props.className).includes('task-id-cell'))
  assert.equal(legacyCells[0].props.title, legacyId)
  assert.equal(legacyCells[1].props.title, undefined) // short-id not truncated => no same-value tooltip
  monitor.show(false)

  // Legacy non-dashboard JEV tab: named + legacy-only ID column.
  const hLegacy = loadDashboardHarness({ locale: 'zh-CN' })
  let legacyPayload = { tools: [], skills: [], taskAnalysis: jevWithTitles }
  const mLegacy = hLegacy.mountMonitor(hLegacy.pane, {
    callMonitor: () => Promise.resolve(legacyPayload),
    view: () => ({ state: { projects: [{ id: 'proj-a', name: 'ChonkyFish' }, { id: 'proj-b', name: 'Workbench' }] } }),
  })
  mLegacy.show(true)
  await hLegacy.flush()
  hLegacy.click(hLegacy.findAll(hLegacy.findAll(hLegacy.getDeep(), n => n.props.role === 'group')[0], b => b.type === 'button')[3])
  await hLegacy.flush()
  const legacyNamed = hLegacy.findAll(hLegacy.getDeep(), n => n.type === 'table' && String(n.props.className).includes('is-tasks'))[0]
  assert.equal(hLegacy.textOf(hLegacy.findAll(legacyNamed, n => n.type === 'th')[1]), '任务名称')
  assert.equal(hLegacy.findAll(legacyNamed, n => String(n.props.className).includes('mon-jev-task-title')).length, 5)
  legacyPayload = { tools: [], skills: [], taskAnalysis: jevLegacyOnly }
  hLegacy.click(hLegacy.findAll(hLegacy.getDeep(), n => n.type === 'button' && String(n.props.className).includes('monitor-refresh'))[0])
  await hLegacy.flush()
  const legacyIdOnly = hLegacy.findAll(hLegacy.getDeep(), n => n.type === 'table' && String(n.props.className).includes('is-tasks'))[0]
  assert.equal(hLegacy.textOf(hLegacy.findAll(legacyIdOnly, n => n.type === 'th')[1]), '任务 ID')
  mLegacy.show(false)

  // CSS layout safeguards.
  const css = readFileSync(new URL('../monitor.css', import.meta.url), 'utf8')
  assert.match(css, /\.mon-detail-title\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/)
  assert.match(css, /\.is-tasks\.has-titles\s*\{[^}]*table-layout:\s*fixed/)
  assert.match(css, /\.mon-jev-task-title\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/)
})
