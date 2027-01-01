import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { createI18n, extractPlaceholders } from '../../../../shared/i18n/index.ts'
import { defaultWorkTranslate, displayStepTitle } from '../algorithms/work-copy.ts'
import { activityRows, diffSummary, formatDuration, groupLabel, liveStepLabel, workingTime } from '../algorithms/activity.ts'
import {
  AGENT_AVATAR_IDS,
  normalizeAgentAvatarId,
  resolveAgentGroupRoster,
  resolveAgentPersona,
  resolveThreadAvatar,
} from '../algorithms/agent-persona.ts'
import { presentBackground } from '../algorithms/background.ts'
import { forkRows } from '../algorithms/fork-rows.ts'
import { messageSpeakerSignature, resolveMessageSpeakers } from '../algorithms/message-speaker.ts'
import { moveCitations, replaceDraftText, responseOpacity, responseRows } from '../algorithms/response.ts'
import { duration, foldTurns } from '../algorithms/turn-fold.ts'
import { viewedImages } from '../algorithms/viewed-images.ts'

const SEED = 20261230

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rand, list) => list[Math.floor(rand() * list.length)]
const int = (rand, min, max) => min + Math.floor(rand() * (max - min + 1))

function withGlobals(t) {
  const prevThought = globalThis.__THOUGHT_PREVIEW_CHARS__
  const prevComposer = globalThis.__WORK_COMPOSER__
  globalThis.__THOUGHT_PREVIEW_CHARS__ = DESKTOP.work.thoughtPreviewSourceChars
  globalThis.__WORK_COMPOSER__ = DESKTOP.work.composer
  t.after(() => {
    if (prevThought === undefined) delete globalThis.__THOUGHT_PREVIEW_CHARS__
    else globalThis.__THOUGHT_PREVIEW_CHARS__ = prevThought
    if (prevComposer === undefined) delete globalThis.__WORK_COMPOSER__
    else globalThis.__WORK_COMPOSER__ = prevComposer
  })
}

test('属性：presentBackground 排序、计数、描述、非有限时间与缺失标签兼容基线', () => {
  const rand = mulberry32(SEED ^ 0x11)
  const kinds = ['subagent', 'command', 'monitor', 'background_task', 'custom_kind']
  const names = { subagent: '子智能体', command: '命令', monitor: '监控任务', background_task: '后台任务' }
  const kindOrder = Object.keys(names)

  // Independent baseline oracle mirroring pre-migration filter + stable sort + join semantics.
  function baselinePresentBackground(thread) {
    if (!thread?.background?.length) return null
    const rows = thread.background.toSorted((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind))
    const only = rows.length === 1 ? rows[0] : null
    const newest = rows.filter(task => task.progress).sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const groups = kindOrder
      .map(kind => {
        const count = rows.filter(task => task.kind === kind).length
        return count ? count + (kind === 'command' ? ' 条' : ' 个') + names[kind] : ''
      })
      .filter(Boolean)
    const label = only ? only.label || names[only.kind] : groups.join('、')
    const title = (thread.backgroundWaiting ? '等待' : '运行中') + ' · ' + label
    const description = only
      ? only.progress
      : newest
        ? newest.label + ' · ' + newest.progress
        : rows.map(task => task.label).join('，')
    return {
      rows,
      title,
      description,
      startedAt: only?.startedAt,
      command: rows.every(task => task.kind !== 'subagent'),
    }
  }

  assert.equal(presentBackground(null), null)
  assert.equal(presentBackground(undefined), null)
  assert.equal(presentBackground({ id: 't', background: [] }), null)

  // Fixed regressions: NaN TimSort order, missing/non-finite updatedAt, empty/missing labels without progress, ties.
  const fixedCases = [
    ['known NaN sequence', {
      id: 'nan-short',
      backgroundWaiting: true,
      background: [
        { id: 't-8', kind: 'other', label: 'lbl-8', progress: 'prog-8', updatedAt: 1 },
        { id: 't-0', kind: 'subagent', label: 'lbl-0', progress: 'prog-0', updatedAt: Number.NaN },
        { id: 't-3', kind: 'background_task', label: 'lbl-3', progress: 'prog-3', updatedAt: 5 },
      ],
    }],
    ['known 11-task NaN sequence (trial=11)', {
      id: 'th-11',
      backgroundWaiting: true,
      background: [
        { id: 't-0', kind: 'subagent', label: 'lbl-0', progress: 'prog-0', updatedAt: Number.NaN, startedAt: 1000 },
        { id: 't-1', kind: 'background_task', label: 'lbl-1', progress: '', updatedAt: 5, startedAt: 1001 },
        { id: 't-2', kind: 'monitor', label: 'lbl-2', progress: '', updatedAt: Number.NaN, startedAt: 1002 },
        { id: 't-3', kind: 'background_task', label: '', progress: 'prog-3', updatedAt: 5, startedAt: 1003 },
        { id: 't-4', kind: 'background_task', label: 'lbl-4', progress: 'prog-4', updatedAt: -3, startedAt: 1004 },
        { id: 't-5', kind: 'subagent', label: 'lbl-5', progress: 'prog-5', updatedAt: 0 },
        { id: 't-6', kind: 'subagent', label: 'lbl-6', progress: '', updatedAt: -3 },
        { id: 't-7', kind: 'command', label: 'lbl-7', progress: 'prog-7', updatedAt: -3, startedAt: 1007 },
        { id: 't-8', kind: 'other', label: 'lbl-8', progress: 'prog-8', updatedAt: 1, startedAt: 1008 },
        { id: 't-9', kind: 'monitor', label: 'lbl-9', progress: '', updatedAt: 1, startedAt: 1009 },
        { id: 't-10', kind: 'background_task', label: 'lbl-10', progress: 'prog-10', updatedAt: Number.NaN, startedAt: 1010 },
      ],
    }],
    ['missing updatedAt (undefined/null/Infinity/-Infinity)', {
      id: 'non-finite',
      backgroundWaiting: false,
      background: [
        { id: 'u1', kind: 'command', label: 'c1', progress: 'p1', updatedAt: undefined },
        { id: 'u2', kind: 'subagent', label: 's1', progress: 'p2', updatedAt: null },
        { id: 'u3', kind: 'monitor', label: 'm1', progress: 'p3', updatedAt: Number.POSITIVE_INFINITY },
        { id: 'u4', kind: 'background_task', label: 'b1', progress: 'p4', updatedAt: Number.NEGATIVE_INFINITY },
      ],
    }],
    ['empty/missing label without progress', {
      id: 'empty-labels',
      backgroundWaiting: false,
      background: [
        { id: 'l1', kind: 'command', label: undefined, progress: '', updatedAt: 1 },
        { id: 'l2', kind: 'subagent', label: null, progress: undefined, updatedAt: 2 },
        { id: 'l3', kind: 'monitor', label: '', progress: '', updatedAt: 3 },
        { id: 'l4', kind: 'background_task', label: 'done', progress: '', updatedAt: 4 },
      ],
    }],
    ['out-of-order equal timestamps', {
      id: 'ties',
      backgroundWaiting: true,
      background: [
        { id: 'e1', kind: 'background_task', label: 'bg', progress: 'p-bg', updatedAt: 10 },
        { id: 'e2', kind: 'command', label: 'cmd1', progress: 'p-cmd1', updatedAt: 10 },
        { id: 'e3', kind: 'command', label: 'cmd2', progress: 'p-cmd2', updatedAt: 10 },
        { id: 'e4', kind: 'subagent', label: 'sub', progress: 'p-sub', updatedAt: 10 },
      ],
    }],
  ]
  for (const [label, thread] of fixedCases) {
    assert.deepEqual(presentBackground(thread), baselinePresentBackground(thread), label)
  }
  assert.equal(presentBackground(fixedCases[0][1]).description, 'lbl-8 · prog-8')
  assert.equal(presentBackground(fixedCases[3][1]).description, '，，，done')

  const updatedChoices = [0, 1, 5, 5, 100, -10, Number.NaN, undefined, null, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const labelChoices = ['', undefined, null]

  for (let trial = 0; trial < 800; trial++) {
    const count = int(rand, 1, 12)
    const tasks = []
    for (let i = 0; i < count; i++) {
      const kind = pick(rand, kinds)
      const label = rand() < 0.35 ? pick(rand, labelChoices) : `task-${i}`
      const progress = rand() < 0.5 ? (rand() < 0.3 ? undefined : '') : `step-${i}`
      const updatedAt = pick(rand, updatedChoices)
      const startedAt = rand() < 0.3 ? undefined : 1000 + i * 500
      tasks.push(Object.freeze({ id: `bg-${i}`, kind, label, progress, updatedAt, startedAt }))
    }
    Object.freeze(tasks)
    const backgroundWaiting = rand() < 0.5
    const thread = Object.freeze({ id: `th-${trial}`, background: tasks, backgroundWaiting })
    const result = presentBackground(thread)
    const expected = baselinePresentBackground(thread)
    const ctx = `seed=${SEED} trial=${trial} input=${JSON.stringify(thread)}`

    assert.deepEqual(result, expected, ctx)
    assert.equal(result.rows.length, tasks.length, ctx)
    assert.equal(result.command, tasks.every(task => task.kind !== 'subagent'), ctx)
  }
})

test('属性：activityRows 子智能体相邻分组、历史归组、等待与 pending 气泡规则', t => {
  withGlobals(t)
  const rand = mulberry32(SEED ^ 0x22)
  const providers = ['codex', 'agy', 'dsh']
  const stepKinds = ['read', 'edit', 'list', 'search', 'command', 'web', 'reasoning', 'plan', 'computer', 'mcp', 'tool', undefined]
  const stepStatuses = ['running', 'completed', 'failed', '']
  const oldTitles = ['执行命令', '文件修改', '分析', '搜索网页', 'MCP 工具', '执行步骤']

  for (let trial = 0; trial < 400; trial++) {
    const turnIds = ['t1', 't2', 't3']
    const activeTurn = pick(rand, turnIds)
    const status = pick(rand, ['idle', 'starting', 'running', 'waiting', 'cancelling', 'completed', 'failed'])
    const messages = []
    let seq = 0
    const len = int(rand, 1, 20)
    for (let i = 0; i < len; i++) {
      const turnId = pick(rand, turnIds)
      const provider = pick(rand, providers)
      const roll = rand()
      if (roll < 0.16) {
        messages.push({ id: `m${seq++}`, role: 'user', turnId, text: `u${i}`, pending: i === len - 1 && rand() < 0.5 })
      } else if (roll < 0.34) {
        messages.push({
          id: `m${seq++}`,
          role: 'assistant',
          turnId,
          provider,
          text: `a${i}`,
          status: pick(rand, ['start', 'continuation', '', 'completed']),
          phase: pick(rand, [undefined, 'commentary', 'final_answer', 'async']),
        })
      } else if (roll < 0.56) {
        const legacy = rand() < 0.35
        messages.push({
          id: `m${seq++}`,
          role: 'agent',
          turnId,
          provider,
          status: pick(rand, ['running', 'completed', 'failed', 'unknown']),
          title: `ag${i}`,
          summary: rand() < 0.5 ? '' : `sum-${i}`,
          ...(legacy && { agentHistory: true }),
        })
      } else if (roll < 0.9) {
        const kind = pick(rand, stepKinds)
        const title = kind === undefined && rand() < 0.6 ? pick(rand, oldTitles) : `s${i}`
        messages.push({
          id: `m${seq++}`,
          role: 'step',
          turnId,
          provider,
          kind,
          title,
          summary: kind === 'edit' ? 'src/a.ts' : kind === 'command' ? 'echo ok' : `subj-${i}`,
          text: title === '分析' && !kind ? (rand() < 0.5 ? '' : 'thought') : rand() < 0.3 ? '' : `out-${i}`,
          status: pick(rand, stepStatuses),
        })
      } else {
        messages.push({ id: `m${seq++}`, role: 'diff', turnId, text: `--- a/src/a.ts\n+++ b/src/a.ts\n-x\n+y-${i}` })
      }
    }
    const thread = {
      id: `th-${trial}`,
      turnId: activeTurn,
      status,
      startedAt: '2026-12-30T00:00:00Z',
      preparingWorktree: rand() < 0.15,
      backgroundHolding: rand() < 0.15,
    }
    const rows = activityRows(messages, thread, '发送中…')
    const ctx = `seed=${SEED} trial=${trial} status=${status} activeTurn=${activeTurn} msgs=${JSON.stringify(messages)}`

    // 1. Empty untyped '分析' steps never survive.
    for (const row of rows) {
      if (row.role === 'activity') {
        for (const step of row.steps) {
          assert.ok(!(step.title === '分析' && step.text === '' && !step.kind), `empty analysis leaked: ${ctx}`)
        }
        // Separate steps (no kind, plan, failed) always stand alone.
        for (const step of row.steps) {
          if (!step.kind || step.kind === 'plan' || step.status === 'failed') {
            assert.equal(row.steps.length, 1, `separate step merged: ${ctx}`)
          }
        }
      }
      // 2. Non-legacy adjacent agent groups stay homogeneous in turnId & provider.
      if (row.role === 'agents' && !row.legacy) {
        assert.ok(row.agents.length >= 1, ctx)
        for (const agent of row.agents) {
          assert.equal(agent.turnId, row.turnId, ctx)
          assert.equal(agent.provider, row.provider, ctx)
          assert.ok(!agent.agentHistory, ctx)
        }
      }
    }
    // 3. No two consecutive non-legacy agent groups share turnId & provider.
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1]
      const curr = rows[i]
      if (prev.role === 'agents' && curr.role === 'agents' && !prev.legacy && !curr.legacy) {
        assert.ok(prev.turnId !== curr.turnId || prev.provider !== curr.provider, `adjacent agents unmerged: ${ctx}`)
      }
    }
    // 4. Bug 396cf46: non-tail running subagents in activeTurn keep thinking row alive when not holding/waiting/preparing.
    const runningAgents = rows.reduce(
      (sum, row) => sum + (row.role === 'agents' && row.turnId === activeTurn
        ? row.agents.filter(agent => agent.status === 'running').length
        : 0),
      0,
    )
    const workingCount = rows.filter(row => row.role === 'working').length
    const thinkingRows = rows.filter(row => row.role === 'thinking')
    assert.ok(thinkingRows.length <= 1, `duplicate thinking row: ${ctx}`)
    if (rows.length && ['starting', 'running', 'waiting', 'cancelling'].includes(status)) {
      assert.equal(workingCount, 1, `expected exactly one working row: ${ctx}`)
      if (status === 'running' && !thread.backgroundHolding && !thread.preparingWorktree && runningAgents > 0) {
        const lastNonThinking = rows.at(-1)?.role === 'thinking' ? rows.at(-2) : rows.at(-1)
        const hasRunningStep = lastNonThinking?.role === 'activity' && Boolean(lastNonThinking.live && lastNonThinking.live.status === 'running')
        const hasRunningCompaction = lastNonThinking?.role === 'compaction' && lastNonThinking.status === 'running'
        if (!hasRunningStep && !hasRunningCompaction) {
          assert.equal(thinkingRows.length, 1, `missing agent-wait thinking: ${ctx}`)
          assert.equal(thinkingRows[0].text, `正在等待 ${runningAgents} 个子智能体`, ctx)
        }
      }
    } else {
      assert.equal(workingCount, 0, ctx)
      const lastMsg = messages.at(-1)
      if (lastMsg?.role === 'user' && lastMsg.pending) {
        assert.equal(thinkingRows.length, 1, `missing pending thinking: ${ctx}`)
        assert.equal(thinkingRows[0].id, `thinking/${lastMsg.id}`, ctx)
        assert.equal(thinkingRows[0].text, '发送中…', ctx)
      } else {
        assert.equal(thinkingRows.length, 0, ctx)
      }
    }
  }
})

test('属性：foldTurns 展开往返等价、探索性失败可折叠、非探索失败与活跃子任务保留、防原型键', () => {
  const rand = mulberry32(SEED ^ 0x33)
  const exploratory = new Set(['read', 'search', 'list'])
  const stepKinds = ['read', 'search', 'list', 'command', 'edit', 'tool', 'mcp', 'web', 'reasoning', 'plan', 'computer', undefined]
  const stepStatuses = ['completed', 'failed', 'running']

  // Prototype-key safety check (implicit bug guard).
  const protoRows = [
    { id: 'p1', role: 'assistant', turnId: 'constructor', text: 'safe' },
    { id: 'p2', role: 'assistant', turnId: 'toString', text: 'safe' },
  ]
  assert.deepEqual(foldTurns(protoRows, {}, new Map()), protoRows)
  assert.deepEqual(responseRows(protoRows, { id: 't', status: 'completed', completedTurns: {} }), [
    { ...protoRows[0], completedAt: undefined, forkable: false, retry: null, forking: false },
    { ...protoRows[1], completedAt: undefined, forkable: false, retry: null, forking: false },
  ])

  for (let trial = 0; trial < 400; trial++) {
    const turnIds = ['t1', 't2']
    const completedTurns = {}
    if (rand() < 0.8) completedTurns.t1 = { startedAt: '2026-12-30T00:00:00Z', completedAt: '2026-12-30T00:00:12.400Z' }
    if (rand() < 0.5) completedTurns.t2 = { startedAt: '2026-12-30T00:01:00Z', completedAt: '2026-12-30T00:01:05.000Z' }
    const rows = []
    const len = int(rand, 1, 18)
    for (let i = 0; i < len; i++) {
      const turnId = i < len / 2 ? turnIds[0] : pick(rand, turnIds)
      const roll = rand()
      if (roll < 0.2) {
        rows.push({
          id: `u${i}`,
          role: 'user',
          turnId,
          text: `ask-${i}`,
          ...(i > 0 && rand() < 0.6 && { steeredAt: `2026-12-30T00:00:0${Math.min(9, i)}Z` }),
        })
      } else if (roll < 0.45) {
        rows.push({
          id: `a${i}`,
          role: 'assistant',
          turnId,
          text: rand() < 0.15 ? '<html><body>hi</body></html>' : `reply-${i}-`.repeat(int(rand, 1, 20)),
          phase: pick(rand, [undefined, 'commentary', 'async', 'final_answer']),
        })
      } else if (roll < 0.7) {
        const steps = Array.from({ length: int(rand, 1, 3) }, () => ({
          kind: pick(rand, stepKinds),
          status: pick(rand, stepStatuses),
          summary: 'tool',
        }))
        rows.push({ id: `act${i}`, role: 'activity', turnId, steps })
      } else if (roll < 0.85) {
        const agents = Array.from({ length: int(rand, 1, 2) }, () => ({
          id: `sub${i}`,
          status: pick(rand, ['completed', 'failed', 'running']),
        }))
        rows.push({ id: `ag${i}`, role: 'agents', turnId, agents })
      } else {
        rows.push({ id: `d${i}`, role: 'diff', turnId, text: '-a\n+b' })
      }
    }
    const ctx = `seed=${SEED} trial=${trial} rows=${JSON.stringify(rows)}`
    const folded = foldTurns(rows, completedTurns, new Map())
    const allOpen = new Map(folded.filter(r => r.role === 'turn-fold').map(r => [r.id, true]))
    const expanded = foldTurns(rows, completedTurns, allOpen)

    // Round-trip: expanding all turn-folds recovers the exact input row sequence.
    assert.deepEqual(expanded.filter(r => r.role !== 'turn-fold'), rows, `round-trip failed: ${ctx}`)
    assert.equal(
      folded.filter(r => r.role === 'turn-fold').length,
      expanded.filter(r => r.role === 'turn-fold').length,
      ctx,
    )
    // Folded visibility invariants for completed turns.
    const visibleIds = new Set(folded.filter(r => r.role !== 'turn-fold').map(r => r.id))
    for (const row of rows) {
      if (!Object.hasOwn(completedTurns, row.turnId)) {
        assert.ok(visibleIds.has(row.id), `uncompleted turn row hidden: ${ctx}`)
        continue
      }
      if (row.role === 'activity') {
        const mustStay = row.steps.some(
          step => !step.kind || step.status === 'running' || (step.status === 'failed' && !exploratory.has(step.kind)),
        )
        if (mustStay) assert.ok(visibleIds.has(row.id), `critical step folded away: ${ctx}`)
      }
      if (row.role === 'agents' && row.agents.some(agent => agent.status !== 'completed')) {
        assert.ok(visibleIds.has(row.id), `incomplete agent folded away: ${ctx}`)
      }
      if (row.role === 'assistant' && row.phase === 'async') {
        assert.ok(visibleIds.has(row.id), `async reply folded away: ${ctx}`)
      }
      if (row.role === 'assistant' && row.text.includes('<html>')) {
        assert.ok(visibleIds.has(row.id), `visual html reply folded away: ${ctx}`)
      }
    }
  }
})

test('属性：forkRows 环检测、边界唯一性、交接前置与非分叉同引用', () => {
  const rand = mulberry32(SEED ^ 0x44)
  const plain = [{ id: '1', role: 'user', turnId: 't1', text: 'hi' }]
  assert.equal(forkRows(plain, { id: 'p', forkedFrom: null }, { threads: [] }), plain)

  // Cycle in forkedFrom must terminate cleanly.
  const cycA = { id: 'a', forkedFrom: { threadId: 'b', turnId: 't1' } }
  const cycB = { id: 'b', forkedFrom: { threadId: 'a', turnId: 't2' } }
  const cycRows = [
    { id: 'r1', role: 'assistant', turnId: 't1', text: '1' },
    { id: 'r2', role: 'assistant', turnId: 't2', text: '2' },
    { id: 'r3', role: 'assistant', turnId: 't3', text: '3' },
  ]
  const cycOut = forkRows(cycRows, cycA, { threads: [cycA, cycB] })
  assert.deepEqual(cycOut.map(r => r.id), ['r1', 'fork/a', 'r2', 'fork/b', 'r3'])

  for (let trial = 0; trial < 300; trial++) {
    const t0 = { id: 'th0', forkedFrom: null }
    const t1 = { id: 'th1', forkedFrom: { threadId: 'th0', turnId: 'turn-1' } }
    const t2 = { id: 'th2', forkedFrom: { threadId: 'th1', turnId: pick(rand, ['turn-1', 'turn-2']) } }
    const rows = Array.from({ length: int(rand, 1, 10) }, (_, i) => ({
      id: `m${i}`,
      role: pick(rand, ['user', 'assistant', 'diff']),
      turnId: pick(rand, ['turn-1', 'turn-2', 'turn-3']),
      text: `x${i}`,
      ...(rand() < 0.2 && {
        forkHandoff: {
          from: { provider: 'codex', model: '' },
          to: { provider: 'agy', model: '' },
        },
      }),
    }))
    const out = forkRows(rows, t2, { threads: [t0, t1, t2], providers: { codex: { name: 'Codex' }, agy: { name: 'AGY' } } })
    const ctx = `seed=${SEED} trial=${trial}`
    // Original rows keep relative order.
    assert.deepEqual(out.filter(r => r.role !== 'fork' && r.role !== 'fork-handoff').map(r => r.id), rows.map(r => r.id), ctx)
    // Each fork id appears at most once.
    const forkIds = out.filter(r => r.role === 'fork').map(r => r.id)
    assert.equal(new Set(forkIds).size, forkIds.length, ctx)
    // Every fork-handoff appears immediately before the row carrying it.
    for (let i = 0; i < out.length; i++) {
      if (out[i].role === 'fork-handoff') {
        assert.ok(out[i + 1]?.forkHandoff, `handoff not preceding its row: ${ctx}`)
        assert.equal(out[i].id, `handoff/${out[i + 1].id}`, ctx)
      }
    }
    // Every fork marker appears after the LAST visible row of its target turnId.
    for (const fork of [t1, t2]) {
      const markerIdx = out.findIndex(r => r.id === `fork/${fork.id}`)
      const lastTargetIdx = out.findLastIndex(r => r.role !== 'fork' && r.turnId === fork.forkedFrom.turnId)
      if (lastTargetIdx < 0) assert.equal(markerIdx, -1, ctx)
      else assert.ok(markerIdx > lastTargetIdx, ctx)
    }
  }
})

test('属性：resolveMessageSpeakers 对偶性、段落隔离与 resolveAgentGroupRoster 不变量', () => {
  const rand = mulberry32(SEED ^ 0x55)
  const roles = ['user', 'assistant', 'turn-fold', 'working', 'thinking', 'activity', 'agents', 'diff', 'fork', 'fork-handoff', 'system', 'notice']
  const turns = ['t1', 't2', 't3', undefined]
  const providers = ['codex', 'agy', '']
  const threadAvatar = resolveThreadAvatar('33333333-3333-4333-8333-333333333333')
  const persona = resolveAgentPersona({ id: 'p1', provider: 'codex', agentRole: 'review' })

  for (let trial = 0; trial < 400; trial++) {
    const rows = Array.from({ length: int(rand, 0, 18) }, (_, i) => {
      const role = pick(rand, roles)
      const turnId = pick(rand, turns)
      const id = role === 'turn-fold' || role === 'working'
        ? `${role}/${turnId || 't1'}/${i}`
        : `r${i}`
      return { id, role, turnId, provider: pick(rand, providers) }
    })
    const inSub = rand() < 0.3
    const speakers = resolveMessageSpeakers(rows, inSub ? { persona, threadAvatar } : { threadAvatar })
    assert.equal(speakers.length, rows.length)
    for (let i = 0; i < rows.length; i++) {
      const s = speakers[i]
      if (!s) continue
      assert.equal(s.showAvatar, !s.continued)
      assert.ok(messageSpeakerSignature(s).length > 0)
      if (inSub) {
        assert.ok(rows[i].role === 'user' || rows[i].role === 'assistant')
        assert.equal(s.kind, rows[i].role === 'user' ? 'main' : 'agent')
      } else if (rows[i].role === 'working') {
        assert.equal(s.kind, 'main')
        assert.equal(s.showAvatar, true)
      } else if (rows[i].role === 'turn-fold') {
        assert.equal(s.kind, 'main')
        assert.equal(s.showAvatar, true)
        assert.equal(s.character, threadAvatar)
      }
    }
  }

  for (let trial = 0; trial < 300; trial++) {
    const avatars = [...AGENT_AVATAR_IDS, '', 'invalid']
    const agents = Array.from({ length: int(rand, 0, 8) }, (_, i) => ({
      id: `a${i}`,
      provider: pick(rand, ['codex', 'agy', 'dsh', 'grok', 'cursor', '']),
      agentRole: pick(rand, ['', 'ui', 'coding', 'review', 'research', 'fast', 'test', 'ops']),
      agentAvatar: pick(rand, avatars),
      status: pick(rand, ['running', 'failed', 'completed', 'unknown', '']),
    }))
    const maxAvatars = int(rand, 1, 5)
    const roster = resolveAgentGroupRoster(agents, { maxAvatars })
    assert.equal(roster.stack.length, Math.min(agents.length, maxAvatars))
    assert.equal(roster.overflow, Math.max(0, agents.length - roster.stack.length))
    assert.equal(new Set(roster.stack.map(m => m.index)).size, roster.stack.length)
    for (const member of roster.members) {
      assert.ok(AGENT_AVATAR_IDS.includes(member.persona.character))
      const expectedExplicit = normalizeAgentAvatarId(agents[member.index].agentAvatar)
      if (expectedExplicit) {
        assert.equal(member.persona.source, 'avatar')
        assert.equal(member.persona.character, expectedExplicit)
      }
    }
    const uniqueChars = new Set(roster.members.map(m => m.persona.character))
    assert.equal(roster.sameCharacter, agents.length > 1 && uniqueChars.size === 1)
    assert.ok(AGENT_AVATAR_IDS.includes(resolveThreadAvatar(`thread-${trial}`)))
    assert.equal(resolveThreadAvatar(`AbC-${trial}`), resolveThreadAvatar(`abc-${trial}`))
  }
})

test('属性：viewedImages 去重/不覆盖、moveCitations/replaceDraftText 偏移守恒与辅助函数边界', () => {
  const rand = mulberry32(SEED ^ 0x66)

  // viewedImages: a running read after a completed read must never overwrite it.
  for (let trial = 0; trial < 200; trial++) {
    const names = ['shot 1.png', 'a%23b#c?.webp', 'diagram.svg']
    const steps = Array.from({ length: int(rand, 1, 10) }, () => {
      const name = pick(rand, names)
      const isViewed = rand() < 0.5
      return {
        kind: pick(rand, ['read', 'command', 'tool']),
        status: pick(rand, ['completed', 'running', 'failed', 'cancelled']),
        ...(isViewed ? { viewedImagePath: `/tmp/${name}` } : { summary: `/work/${name}` }),
      }
    })
    const out = viewedImages(steps, '/work')
    assert.equal(new Set(out.map(item => item.path)).size, out.length)
    for (const item of out) {
      assert.ok(item.path.startsWith('/'))
      assert.equal(item.name, item.path.split('/').at(-1))
      if (item.viewed) {
        const hadCompletedViewed = steps.some(
          s => s.status === 'completed' && s.viewedImagePath === item.path && !item.path.startsWith('/work/'),
        )
        assert.ok(hadCompletedViewed || item.pending)
      }
    }
  }

  // moveCitations / replaceDraftText invariants.
  for (let trial = 0; trial < 300; trial++) {
    const base = 'alpha\uFFFCbeta\uFFFCgamma\uFFFCdelta'
    const offsets = []
    for (let i = 0; i < base.length; i++) if (base[i] === '\uFFFC') offsets.push(i)
    const citations = offsets.map((offset, idx) => ({ offset, citation: { version: 1, messageId: `m${idx}` } }))
    assert.equal(replaceDraftText({ text: base, citations }, base), citations)
    assert.equal(replaceDraftText({ text: base, citations: undefined }, 'changed'), undefined)

    const start = int(rand, 0, base.length)
    const end = int(rand, start, base.length)
    const inserted = 'X'.repeat(int(rand, 0, 8))
    const next = base.slice(0, start) + inserted + base.slice(end)
    const moved = moveCitations(citations, start, end, inserted.length)
    const replaced = replaceDraftText({ text: base, citations }, next)
    for (const entry of moved) {
      assert.equal(next[entry.offset], '\uFFFC')
    }
    for (let i = 1; i < moved.length; i++) assert.ok(moved[i - 1].offset < moved[i].offset)
    for (const entry of replaced) {
      assert.equal(next[entry.offset], '\uFFFC')
    }
  }

  // responseOpacity / duration / workingTime / formatDuration / diffSummary.
  for (let elapsed = -50; elapsed <= 3500; elapsed += 125) {
    const reduced = responseOpacity(elapsed, true)
    const animated = responseOpacity(elapsed, false)
    if (elapsed >= 3000) {
      assert.equal(reduced, undefined)
      assert.equal(animated, undefined)
    } else {
      assert.ok(reduced.endsWith('%') && parseFloat(reduced) >= 0 && parseFloat(reduced) <= 45)
      assert.ok(animated.endsWith('%') && parseFloat(animated) >= 0 && parseFloat(animated) <= 45)
    }
  }
  assert.equal(duration(0), '1 毫秒')
  assert.equal(formatDuration(Number.NaN), '')
  assert.equal(formatDuration(-1), '')
  assert.equal(workingTime('not-a-date', Date.now()).text, '工作中…')
  assert.equal(liveStepLabel({ kind: 'command', summary: 'npm test', title: '执行命令', status: 'running' }).subject, 'npm')
  assert.equal(groupLabel([{ kind: 'read' }, { kind: 'read' }, { kind: 'unknown' }]), '读取 2 次、调用工具 1 次')
  assert.deepEqual(diffSummary('--- a/f.ts\n+++ b/f.ts\n-old\n+new1\n+new2'), { paths: ['f.ts'], added: 2, removed: 1 })
})

test('属性：国际化往返 zh-CN→en→zh-CN 覆盖活动、计时、折叠、背景任务并保留原始文本与历史映射', t => {
  withGlobals(t)
  const zhJson = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/zh-CN.json', import.meta.url), 'utf8'))
  const enJson = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/en.json', import.meta.url), 'utf8'))
  const tZh = createI18n('zh-CN').t
  const tEn = createI18n('en').t
  const CJK = /[\u4e00-\u9fff]/
  const KEY_LEAK = /\b(?:background|activity|composer|agent|status|details|review)\.[a-zA-Z0-9_.]+|\{[a-zA-Z0-9_]+\}/

  // Default translator directly reuses the real zh-CN dictionary and every background.*/activity.* key has matching en/zh placeholders.
  assert.equal(defaultWorkTranslate, tZh)
  const ownedKeys = Object.keys(zhJson).filter(key => key.startsWith('background.') || key.startsWith('activity.'))
  assert.ok(ownedKeys.length >= 60)
  for (const key of ownedKeys) {
    assert.ok(Object.hasOwn(enJson, key), `missing en key ${key}`)
    assert.deepEqual(extractPlaceholders(enJson[key]), extractPlaceholders(zhJson[key]), `placeholder mismatch for ${key}`)
    const sampleParams = Object.fromEntries(extractPlaceholders(zhJson[key]).map(name => [name, '1']))
    assert.equal(defaultWorkTranslate(key, sampleParams), tZh(key, sampleParams), `defaultWorkTranslate drifted for ${key}`)
    assert.doesNotMatch(defaultWorkTranslate(key, sampleParams), KEY_LEAK, `zh key/placeholder leaked for ${key}`)
    assert.doesNotMatch(tEn(key, sampleParams), KEY_LEAK, `en key/placeholder leaked for ${key}`)
  }

  // Exact rounding parity across zh-CN -> en -> zh-CN for duration, workingTime and formatDuration.
  const rand = mulberry32(SEED ^ 0x77)
  const durationSamples = [0, 1, 500, 999, 1000, 1250, 9999, 10000, 59500, 60000, 3599500, 3600000, 3605000, 3666555]
  for (let i = 0; i < 120; i++) durationSamples.push(int(rand, 0, 10_000_000))
  for (const ms of durationSamples) {
    const zh = duration(ms, tZh)
    const en = duration(ms, tEn)
    assert.equal(duration(ms), zh)
    assert.equal(duration(ms, tZh), zh)
    assert.doesNotMatch(en, CJK, `duration(${ms}) leaked CJK: ${en}`)
    assert.deepEqual(en.match(/\d+(?:\.\d+)?/g), zh.match(/\d+(?:\.\d+)?/g), `duration(${ms}) rounding mismatch`)
    const fZh = formatDuration(ms, tZh)
    const fEn = formatDuration(ms, tEn)
    assert.equal(formatDuration(ms), fZh)
    assert.doesNotMatch(fEn, CJK, `formatDuration(${ms}) leaked CJK: ${fEn}`)
    assert.deepEqual(fEn.match(/\d+(?:\.\d+)?/g), fZh.match(/\d+(?:\.\d+)?/g), `formatDuration(${ms}) rounding mismatch`)
    const startedAt = '2026-12-30T00:00:00.000Z'
    const wZh = workingTime(startedAt, Date.parse(startedAt) + ms, tZh)
    const wEn = workingTime(startedAt, Date.parse(startedAt) + ms, tEn)
    assert.equal(workingTime(startedAt, Date.parse(startedAt) + ms).text, wZh.text)
    assert.equal(wEn.next, wZh.next)
    assert.doesNotMatch(wEn.text, CJK, `workingTime(${ms}) leaked CJK: ${wEn.text}`)
    assert.deepEqual(wEn.text.match(/\d+(?:\.\d+)?/g), wZh.text.match(/\d+(?:\.\d+)?/g))
  }
  assert.equal(workingTime('invalid', Date.now(), tEn).text, 'Working…')
  assert.equal(workingTime('invalid', Date.now(), tZh).text, '工作中…')
  assert.equal(formatDuration(Number.NaN, tEn), '')
  assert.equal(formatDuration(-1, tEn), '')

  // groupLabel covers all step kinds + unknown, singular/plural commands, and localized separator.
  const allKinds = ['read', 'list', 'search', 'command', 'edit', 'web', 'reasoning', 'computer', 'mcp', 'tool', 'unknown_kind']
  assert.equal(groupLabel([{ kind: 'command' }], tEn), 'Ran 1 command')
  assert.equal(groupLabel([{ kind: 'command' }, { kind: 'command' }], tEn), 'Ran 2 commands')
  assert.equal(groupLabel([{ kind: 'read' }, { kind: 'command' }], tEn), 'Read 1x, Ran 1 command')
  assert.equal(groupLabel([{ kind: 'read' }, { kind: 'command' }], tZh), '读取 1 次、执行 1 条命令')
  for (let trial = 0; trial < 200; trial++) {
    const steps = Array.from({ length: int(rand, 1, 14) }, () => ({ kind: pick(rand, allKinds) }))
    const zh = groupLabel(steps, tZh)
    const en = groupLabel(steps, tEn)
    assert.equal(groupLabel(steps), zh)
    assert.equal(groupLabel(steps, tZh), zh)
    assert.doesNotMatch(en, CJK, `groupLabel leaked CJK: ${en}`)
    assert.doesNotMatch(en, KEY_LEAK, `groupLabel leaked key: ${en}`)
    assert.doesNotMatch(zh, KEY_LEAK, `groupLabel leaked key: ${zh}`)
  }

  // liveStepLabel translates own actions/fallbacks while preserving raw titles/summaries/paths.
  assert.deepEqual(liveStepLabel({ kind: 'command', summary: '', title: '', status: 'running' }), { action: '正在运行', subject: '命令' })
  assert.deepEqual(liveStepLabel({ kind: 'command', summary: '', title: '', status: 'running' }, tEn), { action: 'Running', subject: 'Command' })
  assert.deepEqual(liveStepLabel({ kind: 'command', summary: '', title: '', status: 'running' }, tZh), { action: '正在运行', subject: '命令' })
  assert.deepEqual(liveStepLabel({ kind: 'tool', summary: '', title: '', status: 'running' }, tEn), { action: 'Calling', subject: 'Tool' })
  assert.deepEqual(liveStepLabel({ kind: 'read', viewedImagePath: '/tmp/原始图片.png', status: 'completed' }, tEn), { action: 'Read', subject: '/tmp/原始图片.png' })
  assert.deepEqual(liveStepLabel({ kind: 'computer', title: '原始应用', summary: '点击按钮', status: 'running' }, tEn), { action: '原始应用', subject: '点击按钮' })
  assert.deepEqual(liveStepLabel({ kind: 'computer', title: '', summary: 'raw', status: 'running' }, tEn), { action: 'Computer Use', subject: 'raw' })

  // Built-in system step titles translate strictly by kind + exact zh-CN match + known provider.
  const systemCases = [
    ['codex', 'command', '执行命令', 'Run command'],
    ['codex', 'read', '读取文件', 'Read file'],
    ['codex', 'read', '查看图片', 'View image'],
    ['codex', 'list', '列出目录', 'List directory'],
    ['codex', 'search', '搜索', 'Search'],
    ['codex', 'edit', '文件修改', 'Edit files'],
    ['codex', 'edit', '新建文件', 'Create file'],
    ['codex', 'edit', '删除文件', 'Delete file'],
    ['codex', 'web', '搜索网页', 'Web search'],
    ['codex', 'web', '打开网页', 'Open page'],
    ['codex', 'web', '页内查找', 'Find in page'],
    ['codex', 'web', '浏览器', 'Browser'],
    ['codex', 'mcp', 'MCP 工具', 'MCP tool'],
    ['codex', 'tool', '调用工具', 'Call tool'],
    ['codex', 'tool', '生成图片', 'Generate image'],
    ['codex', 'tool', '审阅', 'Review'],
    ['codex', 'tool', '等待', 'Wait'],
    ['codex', 'tool', '执行步骤', 'Run step'],
    ['codex', 'reasoning', '分析', 'Analysis'],
    ['codex', 'plan', '制定计划', 'Create plan'],
    ['codex', 'plan', '执行计划', 'Execution plan'],
    ['codex', 'compaction', '压缩上下文', 'Compact context'],
    ['agy', 'command', '执行命令', 'Run command'],
    ['agy', 'read', '读取文件', 'Read file'],
    ['agy', 'edit', '修改文件', 'Modify file'],
    ['agy', 'edit', '删除文件', 'Delete file'],
    ['agy', 'edit', '移动文件', 'Move file'],
    ['agy', 'web', '访问网络', 'Network access'],
    ['agy', 'plan', '执行计划', 'Execution plan'],
    ['codex', 'tool', '工具步骤', 'Tool step'],
  ]
  for (const [provider, kind, zhTitle, enTitle] of systemCases) {
    assert.equal(displayStepTitle({ provider, kind, title: zhTitle }), zhTitle)
    assert.equal(displayStepTitle({ provider, kind, title: zhTitle }, tEn), enTitle)
    assert.equal(displayStepTitle({ provider, kind, title: zhTitle }, tZh), zhTitle)
  }
  // Mismatched kind, unknown provider, non-exact substring, or external title stay untouched.
  assert.equal(displayStepTitle({ provider: 'codex', kind: 'read', title: '执行命令' }, tEn), '执行命令')
  assert.equal(displayStepTitle({ provider: 'custom-ext', kind: 'command', title: '执行命令' }, tEn), '执行命令')
  assert.equal(displayStepTitle({ provider: 'codex', kind: 'command', title: '执行命令 · 自定义' }, tEn), '执行命令 · 自定义')
  assert.equal(displayStepTitle({ provider: 'codex', kind: 'tool', title: '外部自定义标题' }, tEn), '外部自定义标题')
  assert.equal(displayStepTitle({ provider: 'codex', kind: undefined, title: '执行命令' }, tEn), '执行命令')
  assert.deepEqual(liveStepLabel({ provider: 'codex', kind: 'plan', title: '制定计划', summary: '', status: 'running' }, tEn), { action: 'Executing', subject: 'Create plan' })
  assert.deepEqual(liveStepLabel({ provider: 'custom-ext', kind: 'plan', title: '制定计划', summary: '', status: 'running' }, tEn), { action: 'Executing', subject: '制定计划' })
  assert.deepEqual(liveStepLabel({ provider: 'agy', kind: 'edit', title: '修改文件', summary: '', status: 'running' }, tEn), { action: 'Editing', subject: 'Modify file' })

  // presentBackground round-trip, pluralization, waiting/running prefix and raw external text preservation.
  assert.equal(presentBackground({
    id: 'single-cmd',
    backgroundWaiting: false,
    background: [{ id: 'c1', kind: 'command', label: '', progress: '外部进度', updatedAt: 1 }],
  }).title, '运行中 · 命令')
  assert.equal(presentBackground({
    id: 'single-cmd',
    backgroundWaiting: false,
    background: [{ id: 'c1', kind: 'command', label: '', progress: '外部进度', updatedAt: 1 }],
  }, tEn).title, 'Running · Command')
  assert.equal(presentBackground({
    id: 'multi',
    backgroundWaiting: true,
    background: [
      { id: 's1', kind: 'subagent', label: '待确认 · 子任务', progress: '进度一', updatedAt: 5 },
      { id: 'c1', kind: 'command', label: 'npm test', progress: '', updatedAt: 2 },
      { id: 'm1', kind: 'monitor', label: 'watcher', progress: '', updatedAt: 3 },
      { id: 'b1', kind: 'background_task', label: 'job', progress: '', updatedAt: 4 },
    ],
  }, tEn).title, 'Waiting · 1 subagent, 1 command, 1 monitor, 1 background task')
  assert.equal(presentBackground({
    id: 'multi-plural',
    backgroundWaiting: false,
    background: [
      { id: 's1', kind: 'subagent', label: 'a', updatedAt: 1 },
      { id: 's2', kind: 'subagent', label: 'b', updatedAt: 2 },
      { id: 'c1', kind: 'command', label: 'c', updatedAt: 3 },
      { id: 'c2', kind: 'command', label: 'd', updatedAt: 4 },
      { id: 'm1', kind: 'monitor', label: 'e', updatedAt: 5 },
      { id: 'm2', kind: 'monitor', label: 'f', updatedAt: 6 },
      { id: 'b1', kind: 'background_task', label: 'g', updatedAt: 7 },
      { id: 'b2', kind: 'background_task', label: 'h', updatedAt: 8 },
    ],
  }, tEn).title, 'Running · 2 subagents, 2 commands, 2 monitors, 2 background tasks')
  assert.equal(presentBackground({
    id: 'no-progress',
    background: [
      { id: 'b1', kind: 'command', label: '原始A', updatedAt: 1 },
      { id: 'b2', kind: 'command', label: '原始B', updatedAt: 2 },
    ],
  }, tEn).description, '原始A, 原始B')

  // Historical Codex compatibility mappings survive English mode unchanged.
  const legacyMessages = [
    { id: 'u0', role: 'user', turnId: 'h1', text: '用户原文' },
    { id: 'skip', role: 'step', turnId: 'h1', provider: 'codex', title: '分析', text: '' },
    { id: 'old-cmd', role: 'step', turnId: 'h1', provider: 'codex', title: '执行命令', text: '' },
    { id: 'old-cmp', role: 'step', turnId: 'h1', provider: 'codex', kind: 'tool', title: '压缩上下文', status: 'completed', text: 'raw summary' },
  ]
  const legacyRows = activityRows(legacyMessages, { id: 'th-h', status: 'completed' }, undefined, tEn)
  assert.equal(legacyRows.some(row => row.id === 'skip'), false)
  assert.equal(legacyRows.find(row => row.role === 'activity')?.steps[0]?.kind, 'command')
  assert.equal(legacyRows.find(row => row.role === 'compaction')?.id, 'old-cmp')

  // Generative zh-CN -> en -> zh-CN round-trip across active/completed/steer/cancel/waiting/failed/pending.
  const statuses = ['idle', 'starting', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled']
  for (let trial = 0; trial < 200; trial++) {
    const status = pick(rand, statuses)
    const activeTurn = 't1'
    const msgs = [
      { id: 'u1', role: 'user', turnId: 't1', text: 'RAW_USER_原文' },
      ...(rand() < 0.5 ? [{ id: 'ag1', role: 'agent', turnId: 't1', status: 'running', title: 'RAW_AGENT_1' }] : []),
      ...(rand() < 0.4 ? [{ id: 'ag2', role: 'agent', turnId: 't1', status: 'running', title: 'RAW_AGENT_2' }] : []),
      ...(rand() < 0.4 ? [{ id: 'u2', role: 'user', turnId: 't1', text: 'RAW_STEER_追问', steeredAt: '2026-12-30T00:00:05.000Z' }] : []),
      { id: 's1', role: 'step', turnId: 't1', kind: 'read', status: 'completed', summary: 'src/a.ts', text: 'RAW_OUT' },
      { id: 'a1', role: 'assistant', turnId: 't1', text: 'RAW_REPLY_原文' },
    ]
    if (status === 'idle' && rand() < 0.5) msgs.push({ id: 'pending/p1', role: 'user', text: 'RAW_PENDING', pending: true })
    const thread = {
      id: `loc-${trial}`,
      turnId: activeTurn,
      status,
      startedAt: '2026-12-30T00:00:00.000Z',
      preparingWorktree: rand() < 0.25,
      completedTurns: status === 'completed'
        ? { t1: rand() < 0.25 ? { startedAt: null, completedAt: '2026-12-30T00:00:12.400Z' } : { startedAt: '2026-12-30T00:00:00.000Z', completedAt: '2026-12-30T00:00:12.400Z' } }
        : undefined,
    }
    const defaultRows = foldTurns(activityRows(msgs, thread), thread.completedTurns, new Map())
    const zhRows = foldTurns(activityRows(msgs, thread, undefined, tZh), thread.completedTurns, new Map(), tZh)
    const enRows = foldTurns(activityRows(msgs, thread, undefined, tEn), thread.completedTurns, new Map(), tEn)
    const roundTrip = foldTurns(activityRows(msgs, thread, undefined, tZh), thread.completedTurns, new Map(), tZh)
    assert.deepEqual(defaultRows, zhRows, `default path drifted from zh-CN dict trial=${trial} status=${status}`)
    assert.deepEqual(roundTrip, zhRows, `round-trip drift trial=${trial} status=${status}`)
    for (const row of enRows) {
      if (row.role === 'working' || row.role === 'thinking' || row.role === 'turn-fold') {
        assert.doesNotMatch(row.text, CJK, `row.text leaked CJK in en: ${row.role} -> ${row.text}`)
        assert.doesNotMatch(row.text, KEY_LEAK, `row.text leaked key in en: ${row.role} -> ${row.text}`)
      }
      if (row.role === 'user' || row.role === 'assistant') {
        assert.ok(row.text.startsWith('RAW_'), `external text altered: ${row.text}`)
      }
    }
    for (const row of defaultRows) {
      if (row.role === 'working' || row.role === 'thinking' || row.role === 'turn-fold') {
        assert.doesNotMatch(row.text, KEY_LEAK, `row.text leaked key in default zh-CN: ${row.role} -> ${row.text}`)
      }
    }
  }
})
