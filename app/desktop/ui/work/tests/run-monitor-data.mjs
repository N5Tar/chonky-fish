import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCallMonitorData } from '../monitor-data.ts'

const task = {
  taskId: 'task-1', projectId: 'project-1', turns: 2, updatedAt: '2026-12-31T00:00:00Z', relation: 'continue',
  title: 'Build a fish', status: 'completed', startedAt: '2026-12-31T00:00:00Z', durationMs: 1000,
  tools: 3, tokens: 90, retries: 0, verified: true, gap: false, secret: 'strip me',
}
const tokens = {
  input: 100, output: 20, read: 30, write: 5, validInput: 100, validRequests: 1,
  requests: 1, writeRequests: 1, unknownInput: 70, apiKey: 'strip me',
}
const dashboard = {
  summary: { total: 2, completed: 1, failed: 1, retried: null, verified: 1, medianMs: 120, p95Ms: 500,
    skillTurns: 3, turns: 4, hidden: 'strip me' },
  trend: [{ date: '2026-12-31', total: 2, failed: 1, completed: 1, medianMs: 120, hitRate: 0.3, hidden: true }],
  recent: [task], tasks: [task], matched: 1, page: 0, pageSize: 8,
  usage: { ...tokens, providers: [{ ...tokens, name: 'local', hidden: true }], unassigned: 2, partial: true },
  health: { queued: 1, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 1, gapCount: 1,
    gaps: [{ at: '2026-12-31T00:00:00Z', reason: 'overflow', count: 2, projectId: 'project-1', taskId: 'task-1', hidden: true }],
    secret: 'strip me' },
  detail: { task, waitMs: 10, children: 0, events: [{ at: '2026-12-31T00:00:00Z', kind: 'start', label: 'Started', private: true }],
    calls: { tools: [{ name: 'shell', count: 1, timed: 1, total: 2, average: 2, failed: 1, private: true }], skills: [] },
    usage: tokens, truncated: false, private: true },
  privateData: 'strip me',
}

test('dashboard is validated and rebuilt from its explicit public fields', () => {
  const parsed = parseCallMonitorData({
    tools: [{ name: 'shell', count: 2, timed: 1, total: 100, average: 100, failed: 1, private: true }],
    skills: [{ name: 'review', count: 2, private: true }], dashboard, privateData: 'strip me',
  })
  assert.equal(parsed.tools[0].failed, 1)
  assert.deepEqual(parsed.tools[0], { name: 'shell', count: 2, timed: 1, total: 100, average: 100, failed: 1 })
  assert.equal(parsed.dashboard.summary.total, 2)
  assert.equal(parsed.dashboard.tasks[0].taskId, 'task-1')
  assert.equal(parsed.dashboard.health.gaps[0].taskId, 'task-1')
  assert.equal(parsed.dashboard.detail.events[0].kind, 'start')
  assert.equal('privateData' in parsed, false)
  assert.equal('hidden' in parsed.dashboard.summary, false)
  assert.equal('private' in parsed.dashboard.detail.events[0], false)
  assert.equal('apiKey' in parsed.dashboard.usage, false)
})

test('tokenMissingReason 仅接受白名单并只随 null tokens 保留，兼容旧响应', () => {
  const withReason = { ...task, tokens: null, tokenMissingReason: 'unreported' }
  const unknown = { ...task, tokens: null, tokenMissingReason: 'provider-mismatch' }
  const nonNull = { ...task, tokens: 0, tokenMissingReason: 'no-data' }
  const parsed = parseCallMonitorData({ tools: [], skills: [], dashboard: {
    ...dashboard, recent: [withReason, unknown, nonNull], tasks: [withReason, unknown, nonNull],
    detail: { ...dashboard.detail, task: withReason },
  } }).dashboard
  assert.equal(parsed.recent[0].tokenMissingReason, 'unreported')
  assert.equal('tokenMissingReason' in parsed.recent[1], false)
  assert.equal('tokenMissingReason' in parsed.recent[2], false)
  assert.equal(parsed.tasks[0].tokenMissingReason, 'unreported')
  assert.equal(parsed.detail.task.tokenMissingReason, 'unreported')
  assert.equal('tokenMissingReason' in parseCallMonitorData({ tools: [], skills: [], dashboard }).dashboard.recent[0], false)
})

test('an invalid dashboard or unrecognized nested enum fails closed', () => {
  assert.throws(() => parseCallMonitorData({ tools: [], skills: [], dashboard: { ...dashboard, health: null } }), /Monitor unavailable/)
  assert.throws(() => parseCallMonitorData({ tools: [], skills: [], dashboard: {
    ...dashboard, health: { ...dashboard.health, gaps: [{ at: 'now', reason: 'secret', count: null }] },
  } }), /Monitor unavailable/)
})

test('有效读取量独立通过页面边界，命中率排除输入未知的请求', async () => {
  const { computeTokenBreakdown } = await import('../algorithms/monitor-dashboard.ts')
  const raw = { tools: [], skills: [], dashboard: { ...dashboard,
    usage: { ...dashboard.usage, validRead: 20, read: 30, requests: 2 } } }
  const result = parseCallMonitorData(raw)
  assert.equal(result.dashboard.usage.read, 30)
  assert.equal(computeTokenBreakdown(result.dashboard.usage).hitRate, '20.0%')
  raw.dashboard.usage.validRead = 101
  assert.throws(() => parseCallMonitorData(raw))
})

test('usagePending 布尔字段严格解析且缺省不伪造', () => {
  const omitted = parseCallMonitorData({ tools: [], skills: [], dashboard })
  assert.equal('usagePending' in omitted.dashboard, false)

  const pendingTrue = parseCallMonitorData({
    tools: [], skills: [], dashboard: { ...dashboard, usagePending: true, usage: null },
  })
  assert.equal(pendingTrue.dashboard.usagePending, true)
  assert.equal(pendingTrue.dashboard.usage, null)

  const pendingFalse = parseCallMonitorData({
    tools: [], skills: [], dashboard: { ...dashboard, usagePending: false },
  })
  assert.equal(pendingFalse.dashboard.usagePending, false)

  for (const bad of ['true', 1, 0, null, {}]) {
    assert.throws(() => parseCallMonitorData({
      tools: [], skills: [], dashboard: { ...dashboard, usagePending: bad },
    }), /Monitor unavailable/)
  }
})

test('MAX_SAFE_INTEGER 与部分值通过解析边界，单遍工具/技能校验保持 fail-closed', () => {
  const max = Number.MAX_SAFE_INTEGER
  const parsed = parseCallMonitorData({
    tools: [{ name: 'shell', count: max, timed: 1, total: max, average: max, failed: max }],
    skills: [{ name: 'review', count: max }],
    dashboard: {
      ...dashboard,
      summary: { ...dashboard.summary, total: max, completed: max, failed: 0 },
      usage: {
        input: max, output: null, read: max, write: null, validRead: max,
        validInput: max, validRequests: 1, requests: 2, writeRequests: 0, unknownInput: 0,
        providers: [{
          name: 'big', input: max, output: max, read: 0, write: 0,
          validInput: max, validRequests: 1, requests: 1, writeRequests: 0, unknownInput: 0,
        }],
        unassigned: 0, partial: true,
      },
    },
  })
  assert.equal(parsed.dashboard.usage.input, max)
  assert.equal(parsed.dashboard.usage.output, null)
  assert.equal(parsed.dashboard.usage.providers[0].output, max)

  assert.throws(() => parseCallMonitorData({
    tools: [{ name: 'bad', count: Number.NaN, timed: 0, total: null, average: null }],
    skills: [],
  }), /Monitor unavailable/)
  assert.throws(() => parseCallMonitorData({
    tools: [{ name: 'bad', count: 1, timed: Number.POSITIVE_INFINITY, total: null, average: null }],
    skills: [],
  }), /Monitor unavailable/)
  assert.throws(() => parseCallMonitorData({
    tools: [{ name: 'bad', count: 1, timed: 0, total: null, average: null, failed: -1 }],
    skills: [],
  }), /Monitor unavailable/)
  assert.throws(() => parseCallMonitorData({
    tools: [],
    skills: [{ name: 'bad', count: -1 }],
  }), /Monitor unavailable/)
})

test('可选 title 白名单解析兼容旧响应并剥离异常字段与超长标题', () => {
  const xss = '<img src=x onerror=alert(1)> & "quoted"'
  const maxTitle = '标'.repeat(256)
  const overTitle = '长'.repeat(257)
  const extras = { titleHtml: '<b>evil</b>', rawPrompt: 'secret', sessionTitle: 'no-link' }
  const badTitles = ['   ', 123, null, { text: 'no' }, 'bad\nline', 'bad\u0000nul', overTitle]
  const jevBase = { projectId: 'p1', turns: 1, updatedAt: '2026-12-31T08:00:00Z', relation: 'new' }

  const parsed = parseCallMonitorData({
    tools: [],
    skills: [],
    taskAnalysis: {
      status: 'ready',
      pending: 0,
      tasks: [
        { ...jevBase, taskId: 'ja-named', title: '  修复任务标题  ', ...extras },
        { ...jevBase, taskId: 'ja-legacy', ...extras },
        { ...jevBase, taskId: 'ja-xss', title: xss },
        { ...jevBase, taskId: 'ja-max', title: maxTitle },
        ...badTitles.map((title, i) => ({ ...jevBase, taskId: `ja-bad-${i}`, title })),
      ],
    },
    dashboard: {
      ...dashboard,
      recent: [
        { ...task, taskId: 'mt-trimmed', title: '  优化监控  ', ...extras },
        { ...task, taskId: 'mt-legacy', title: '#12345678' },
        { ...task, taskId: 'mt-xss', title: xss },
        ...badTitles.map((title, i) => ({ ...task, taskId: `mt-bad-${i}`, title })),
      ],
      tasks: [{ ...task, taskId: 'mt-omitted', title: undefined }],
      health: {
        ...dashboard.health,
        gaps: [
          { at: '2026-12-31T08:00:00Z', reason: 'overflow', count: 2, projectId: 'p1', taskId: 'g-1', title: '  缺口任务名  ', ...extras },
          { at: '2026-12-31T08:01:00Z', reason: 'overflow', count: 1, taskId: 'g-2' },
          { at: '2026-12-31T08:02:00Z', reason: 'unknown', count: null, taskId: 'g-3', title: xss },
          ...badTitles.map((title, i) => ({ at: `2026-12-31T08:1${i}:00Z`, reason: 'unknown', count: null, taskId: `g-bad-${i}`, title })),
        ],
      },
      detail: { ...dashboard.detail, task: { ...task, taskId: 'mt-detail', title: undefined } },
    },
  })

  assert.equal(parsed.taskAnalysis.tasks[0].title, '修复任务标题')
  assert.equal('titleHtml' in parsed.taskAnalysis.tasks[0], false)
  assert.equal('title' in parsed.taskAnalysis.tasks[1], false)
  assert.equal(parsed.taskAnalysis.tasks[2].title, xss)
  assert.equal(parsed.taskAnalysis.tasks[3].title, maxTitle)
  for (let i = 0; i < badTitles.length; i++) {
    assert.equal('title' in parsed.taskAnalysis.tasks[4 + i], false)
    assert.equal(parsed.dashboard.recent[3 + i].title, '')
    assert.equal('title' in parsed.dashboard.health.gaps[3 + i], false)
  }

  assert.equal(parsed.dashboard.recent[0].title, '优化监控')
  assert.equal('titleHtml' in parsed.dashboard.recent[0], false)
  assert.equal(parsed.dashboard.recent[1].title, '#12345678')
  assert.equal(parsed.dashboard.recent[2].title, xss)
  assert.equal(parsed.dashboard.tasks[0].title, '')
  assert.equal(parsed.dashboard.detail.task.title, '')

  assert.equal(parsed.dashboard.health.gaps[0].title, '缺口任务名')
  assert.equal('titleHtml' in parsed.dashboard.health.gaps[0], false)
  assert.equal('title' in parsed.dashboard.health.gaps[1], false)
  assert.equal(parsed.dashboard.health.gaps[2].title, xss)
})
