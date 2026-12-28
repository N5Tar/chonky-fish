import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSendStartLayoutOnly } from '../algorithms/send-start-render.js'

const makeSnapshot = (overrides = {}) => {
  const messages = overrides.messages ?? []
  const thread = overrides.thread ?? { id: 't1', status: 'completed', turnId: 'r1', messages }
  return {
    fromWorkspace: true,
    reason: undefined,
    ready: true,
    disconnected: false,
    sending: false,
    thread,
    threads: [thread],
    messages,
    status: thread.status,
    turnId: thread.turnId,
    issues: [],
    providers: { agy: { name: 'AGY' } },
    cwd: '/repo',
    locale: 'zh-CN',
    forking: undefined,
    canRetry: false,
    ...overrides,
  }
}

test('仅从未发送到 sending 且全部时间线输入保持一致时允许仅刷新布局', () => {
  const prev = makeSnapshot()
  assert.equal(isSendStartLayoutOnly(null, { ...prev, sending: true }), false)
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true }), true)
  // scopedState 会重建 providers 对象，非分叉线程不读取它，仍允许命中；分叉线程要求同引用。
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true, providers: { agy: { name: 'AGY' } } }), true)
  const forked = { id: 't2', status: 'completed', turnId: 'r2', forkedFrom: { threadId: 't1', turnId: 'r1' }, messages: prev.messages }
  const prevForked = makeSnapshot({ thread: forked, threads: [forked] })
  assert.equal(isSendStartLayoutOnly(prevForked, { ...prevForked, sending: true }), true)
  assert.equal(isSendStartLayoutOnly(prevForked, { ...prevForked, sending: true, providers: { agy: { name: 'AGY' } } }), false)
})

test('非发送起始、非 workspace 触发或任意输入变化均走原完整流程', () => {
  const prev = makeSnapshot()
  const base = { ...prev, sending: true }
  const cases = [
    ['未进入 sending', prev],
    ['已经在 sending', { ...base, sending: true }, base],
    ['sending 回落到 false', prev, base],
    ['非 workspace.changed 调用', { ...base, fromWorkspace: false }],
    ['带 reason 的 render', { ...base, reason: 'focus' }],
    ['ready 变化', { ...base, ready: false }],
    ['disconnected 变化', { ...base, disconnected: true }],
    ['thread 引用变化', { ...base, thread: { ...prev.thread } }],
    ['threads 引用变化', { ...base, threads: [...prev.threads] }],
    ['messages 引用变化（原地历史加载）', { ...base, messages: [...prev.messages] }],
    ['status 变化（流式/运行）', { ...base, status: 'running' }],
    ['turnId 变化', { ...base, turnId: 'r2' }],
    ['issues 引用变化', { ...base, issues: [] }],
    ['cwd 变化', { ...base, cwd: '/other' }],
    ['locale 变化', { ...base, locale: 'en' }],
    ['forking 变化', { ...base, forking: 'u1' }],
    ['canRetry 变化', { ...base, canRetry: true }],
  ]
  for (const [label, next, before = prev] of cases) {
    assert.equal(isSendStartLayoutOnly(before, next), false, label)
  }
})
