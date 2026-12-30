import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isPendingFollowUpVisible, isPendingStartCommitted, isSendStartLayoutOnly, pendingUserBubble } from '../algorithms/send-start-render.js'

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
    pendingMessage: null,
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

function mulberry32(seed) {
  return () => {
    let t = (seed += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('仅从未发送到 sending 且全部时间线输入保持一致时允许仅刷新布局', () => {
  const prev = makeSnapshot()
  const pending = { id: 'pending/u1', role: 'user', text: 'hi', pending: true }
  assert.equal(isSendStartLayoutOnly(null, { ...prev, sending: true }), false)
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true }), true)
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true, pendingMessage: pending }), false)
  assert.equal(isSendStartLayoutOnly({ ...prev, pendingMessage: pending }, { ...prev, sending: true, pendingMessage: pending }), true)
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
    ['pendingMessage 变化（出现待发送气泡）', { ...base, pendingMessage: { id: 'pending/1', role: 'user', text: 'x', pending: true } }],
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

test('生成式属性测试：按 inputId 精确接替，区分多窗口同文、历史前插、steer(id) 与队列转正(inputId)', () => {
  const rand = mulberry32(20261230)
  const drafts = ['hi', '/bloodlust\nkeep', '回复\x1efish-files:[{"path":"/a.txt","kind":"file"}]']
  for (let trial = 0; trial < 200; trial++) {
    const draft = drafts[Math.floor(rand() * drafts.length)]
    const inputId = 'winA-' + trial
    const otherId = 'winB-' + trial
    const row = { id: 'pending/' + inputId, role: 'user', text: draft, pending: true }
    const task = { inputId, row }

    // 旧历史、另一窗口同文 startTurn、同 turn.inputId 的 steer 行、非 user 角色均不得消隐 winA。
    const unrelated = [
      { id: 'old-' + trial, inputId: 'old-' + trial, role: 'user', text: draft },
      { id: 'msgB-' + trial, inputId: otherId, role: 'user', text: draft },
      { id: 'steer-' + trial, inputId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' },
      { id: inputId, inputId, role: 'assistant', text: draft },
    ]
    assert.equal(isPendingStartCommitted(inputId, unrelated), false)
    assert.equal(pendingUserBubble(task, { messages: unrelated }), row)

    // 正式 startTurn（message.inputId === turn.inputId）在任何位置均精确接替。
    const real = { id: 'real-' + trial, inputId, role: 'user', text: draft }
    const at = Math.floor(rand() * (unrelated.length + 1))
    const merged = [...unrelated.slice(0, at), real, ...unrelated.slice(at)]
    assert.equal(isPendingStartCommitted(inputId, merged), true)
    assert.equal(pendingUserBubble(task, { messages: merged }), null)

    // followUp：区分等待区(id)、steer(message.id=inputId) 与队列转正(message.inputId=inputId)。
    const fId = 'fu-' + trial
    const followTask = { type: 'followUp', body: { inputId: fId, draft, mode: rand() < 0.5 ? 'steer' : 'queue' } }
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: unrelated }), true)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [{ id: fId, text: draft, state: 'queued' }], messages: unrelated }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: fId, inputId: otherId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' }] }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: 'promoted-' + trial, inputId: fId, role: 'user', text: draft }] }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: 'other-steer-' + trial, inputId: fId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' }] }), true)
  }
})
