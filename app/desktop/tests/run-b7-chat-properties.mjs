/**
 * Batch 7 chat 组永久属性测试：固定种子生成输入/操作序列 + 独立 oracle。
 * 覆盖 history.txt 提炼的历史 bug 与隐式不变量；零 .ai / 外部网络 / 真实 CLI 依赖。
 *
 *   node app/desktop/tests/run-b7-chat-properties.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { contextBudget, estimateTokens, prefixLength, reachesBudget } from '../algorithms/chat-context.ts'
import {
  coalesceReportItems,
  formatFallbackReport,
  isSafeReportText,
  readTurnDedupeKeys,
  reportDedupeKeys,
  validateReportEvent,
} from '../algorithms/work-report.ts'
import { summarizeHistory } from '../chat-compaction.ts'
import { registerChatRoutes } from '../chat-http.ts'
import { createPrivateToolFilter } from '../chat-memory.ts'
import { createWorkHandoffBridge, turnWorkHandoff } from '../chat-work.ts'
import {
  createDesktopRegistry,
  createFishRuntime,
  loopbackRejection,
  repairToolPairs,
  sanitizeAssistantText,
  validateSessionTarget,
  visibleAssistantText,
} from '../fish-runtime.ts'
import { createPiHost } from '../pi-host.ts'
import { createWorkReportCoordinator } from '../work-report.ts'

const SEED = 0xb7c4a701
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const CHAT_GROUP_STEMS = [
  'app/desktop/algorithms/chat-context',
  'app/desktop/algorithms/work-report',
  'app/desktop/chat-compaction',
  'app/desktop/chat-http',
  'app/desktop/chat-memory',
  'app/desktop/chat-work',
  'app/desktop/companion/codex',
  'app/desktop/companion/pi-sdk-entry',
  'app/desktop/companion/prompt',
  'app/desktop/fish-runtime',
  'app/desktop/pi-direct',
  'app/desktop/pi-host',
  'app/desktop/pi-memory-extension',
  'app/desktop/pi-work-extension',
  'app/desktop/work-report',
]

function makeRng(seed = SEED) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 0x100000000
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function randomText(rng, maxLen = 40) {
  const alphabet = ['a', 'Z', '0', ' ', '\n', '"', '\\', '鱼', '中', 'é', 'Ω', '🚀', '😀', '\u0007', '<', '|', '｜', '/', ']', 'β']
  const len = randInt(rng, 0, maxLen)
  let out = ''
  for (let i = 0; i < len; i += 1) out += pick(rng, alphabet)
  return out
}

function oracleEstimateTokens(value) {
  const payload = JSON.stringify(value)
  const ascii = payload.replace(/[^\x00-\x7f]/g, '').length
  return Math.ceil(ascii / 4 + (Buffer.byteLength(payload) - ascii) / 3)
}

function oracleSanitize(text, { streaming = false } = {}) {
  let out = String(text || '')
  if (!out) return ''
  const before = out
  out = out.replace(/<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*(function_calls|calls|invoke)\b[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*\1\s*>|$)/gi, '')
  out = out.replace(/<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>|$)/gi, '')
  out = out.replace(/<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>/gi, '')
  if (streaming) {
    out = out.replace(/<[|｜]{1,3}(?:\s*D(?:S(?:M(?:L(?:\s*[|｜]*)?)?)?)?)?$/i, '')
    return out !== before ? out.trim() : out.trimStart()
  }
  return out.trim()
}

function oracleValidateReportEvent(frame, limits = DESKTOP.work.companion) {
  const keys = ['type', 'reportRef', 'sessionKey', 'turnKey', 'itemKey', 'eventKind', 'version']
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return null
  const own = Object.keys(frame)
  if (own.length !== keys.length || !own.every(k => keys.includes(k))) return null
  if (frame.type !== 'work.report.event') return null
  if (!/^rr_[a-f0-9]{24}$/.test(frame.reportRef)) return null
  if (!/^sk_[a-f0-9]{24}$/.test(frame.sessionKey)) return null
  if (!/^tk_[a-f0-9]{24}$/.test(frame.turnKey)) return null
  if (!/^ik_[a-f0-9]{24}$/.test(frame.itemKey)) return null
  if (typeof frame.eventKind !== 'string' || !limits.reportEventKinds.includes(frame.eventKind)) return null
  if (!Number.isSafeInteger(frame.version) || frame.version < 1) return null
  if (Buffer.byteLength(JSON.stringify(frame)) > limits.maxReportEventBytes) return null
  return {
    reportRef: frame.reportRef,
    sessionKey: frame.sessionKey,
    turnKey: frame.turnKey,
    itemKey: frame.itemKey,
    eventKind: frame.eventKind,
    version: frame.version,
  }
}

test('静态约束：chat 组 15 个严格 .ts 完整迁移、原 .js 已删且无动态包静态值依赖', () => {
  for (const stem of CHAT_GROUP_STEMS) {
    const tsPath = join(REPO_ROOT, stem + '.ts')
    const jsPath = join(REPO_ROOT, stem + '.js')
    assert.equal(existsSync(tsPath), true, `missing ${stem}.ts`)
    assert.equal(existsSync(jsPath), false, `stale ${stem}.js`)
    const src = readFileSync(tsPath, 'utf8')
    assert.doesNotMatch(src, /@ts-(?:ignore|expect-error|nocheck)/, stem)
    assert.doesNotMatch(src, /\bas\s+unknown\s+as\b/, stem)
    assert.doesNotMatch(src, /(?:\:\s*any\b|\bas\s+any\b|<any>)/, stem)
    assert.doesNotMatch(src, /\buse(?:Layout)?Effect\s*\(/, stem)
    if (stem !== 'app/desktop/companion/pi-sdk-entry') {
      assert.doesNotMatch(src, /^\s*import\s+(?!type\b)[^;]*['"]@earendil-works\//m, `${stem} must not statically import @earendil-works/*`)
    }
  }
})

test('chat-context oracle：estimateTokens / contextBudget / reachesBudget / prefixLength 固定种子等价', () => {
  const rng = makeRng(SEED ^ 0x101)
  for (let i = 0; i < 250; i += 1) {
    const sample = i % 5 === 0
      ? randomText(rng, 80) + '\ud800'
      : {
          role: pick(rng, ['user', 'assistant', 'tool', 'system']),
          content: randomText(rng, 100),
          meta: [randInt(rng, -999, 999), rng() < 0.5, null, randomText(rng, 12)],
        }
    assert.equal(estimateTokens(sample), oracleEstimateTokens(sample), `case ${i}`)
  }

  for (let i = 0; i < 100; i += 1) {
    const defaults = {
      defaultWindow: randInt(rng, 1000, 200000),
      reserveTokens: randInt(rng, 100, 32000),
      keepRecentTokens: randInt(rng, 100, 32000),
    }
    const rawWindow = pick(rng, [undefined, null, 0, -50, 1.5, NaN, Infinity, 64, 4096, 128000])
    const actual = contextBudget({ contextWindow: rawWindow }, defaults)
    const win = Number.isSafeInteger(rawWindow) && rawWindow > 0 ? rawWindow : defaults.defaultWindow
    const expected = {
      threshold: win - Math.min(defaults.reserveTokens, Math.ceil(win / 4)),
      recent: Math.min(defaults.keepRecentTokens, Math.floor(win / 4)),
    }
    assert.deepEqual(actual, expected)
    const msgs = [{ role: 'user', content: randomText(rng, 30) }]
    const tools = [{ name: 't' }]
    const est = oracleEstimateTokens({ messages: msgs, tools })
    const usage = rng() < 0.5 ? null : { tokens: randInt(rng, 0, win), estimate: randInt(rng, 0, win) }
    const expectedUsed = usage ? usage.tokens + est - usage.estimate : est
    assert.equal(reachesBudget(msgs, tools, actual, usage), expectedUsed >= actual.threshold)
  }

  // prefixLength invariant: never cuts inside a tool sequence and never returns 0 unless entries is empty.
  for (let i = 0; i < 200; i += 1) {
    const len = randInt(rng, 0, 20)
    const entries = []
    for (let j = 0; j < len; j += 1) {
      const role = j === 0 ? 'user' : pick(rng, ['user', 'assistant', 'tool'])
      entries.push({ role, content: randomText(rng, 40) })
    }
    const recent = randInt(rng, 0, 400)
    const cut = prefixLength(entries, recent)
    let cost = 0
    let expectedCut = entries.length
    for (let j = entries.length - 1; j > 0; j -= 1) {
      cost += oracleEstimateTokens(entries[j])
      if (cost > recent) break
      if (entries[j].role === 'user') expectedCut = j
    }
    assert.equal(cut, expectedCut)
    assert.ok(cut === entries.length || (cut > 0 && entries[cut].role === 'user'))
  }
})

test('work-report 算法 oracle：帧校验、字节预算、去重键、安全文本与兜底文案清洗', () => {
  const rng = makeRng(SEED ^ 0x202)
  const hex24 = () => Array.from({ length: 24 }, () => pick(rng, '0123456789abcdef')).join('')
  const baseValid = () => ({
    type: 'work.report.event',
    reportRef: 'rr_' + hex24(),
    sessionKey: 'sk_' + hex24(),
    turnKey: 'tk_' + hex24(),
    itemKey: 'ik_' + hex24(),
    eventKind: pick(rng, DESKTOP.work.companion.reportEventKinds),
    version: randInt(rng, 1, 100000),
  })

  for (let i = 0; i < 250; i += 1) {
    const frame = baseValid()
    const limits = i % 7 === 0
      ? { reportEventKinds: ['a"b', '完成', 'completed'], maxReportEventBytes: randInt(rng, 160, 280) }
      : { reportEventKinds: DESKTOP.work.companion.reportEventKinds, maxReportEventBytes: randInt(rng, 175, 220) }
    const mutation = i % 10
    if (mutation === 1) frame.extra = 1
    else if (mutation === 2) delete frame.itemKey
    else if (mutation === 3) frame.version = pick(rng, [0, -1, 1.5, '1', NaN])
    else if (mutation === 4) frame.eventKind = pick(rng, ['a"b', '完成', 'unknown_kind', 123])
    else if (mutation === 5) frame.reportRef = 'rr_' + hex24().toUpperCase()
    else if (mutation === 6) frame.type = 'work.handoff.result'
    else if (mutation === 7) Object.defineProperty(frame, '__proto__', { value: { extra: 1 }, enumerable: true })
    assert.deepEqual(validateReportEvent(frame, limits), oracleValidateReportEvent(frame, limits), `frame ${i}`)
  }

  // Dedupe keys & readTurnDedupeKeys
  const ev = baseValid()
  assert.equal(reportDedupeKeys({ ...ev, eventKind: 'needs_attention' })[1], `pending:${ev.sessionKey}:${ev.turnKey}:${ev.itemKey}:chat`)
  assert.equal(reportDedupeKeys({ ...ev, eventKind: 'held' })[1], `held:${ev.sessionKey}:${ev.itemKey}:chat`)
  for (const kind of ['completed', 'failed', 'unknown']) {
    assert.equal(reportDedupeKeys({ ...ev, eventKind: kind })[1], `term:${ev.sessionKey}:${ev.turnKey}:chat`)
  }
  assert.deepEqual(
    readTurnDedupeKeys({ sessionKey: ev.sessionKey, turnKey: ev.turnKey, eventKind: 'needs_attention', itemKeys: [ev.itemKey, 'bad'] }),
    [`pending:${ev.sessionKey}:${ev.turnKey}:${ev.itemKey}:chat`],
  )
  assert.deepEqual(coalesceReportItems([1, 2, 3, 4], 2), { batch: [1, 2], rest: [3, 4] })
  assert.deepEqual(coalesceReportItems([1, 2, 3], 0), { batch: [1], rest: [2, 3] })

  // Safety checks: reject lone surrogates, control chars, DSML leaks
  assert.equal(isSafeReportText('正常汇报'), true)
  assert.equal(isSafeReportText('   '), false)
  assert.equal(isSafeReportText('bad\ud800text'), false)
  assert.equal(isSafeReportText('bad\x00text'), false)
  assert.equal(isSafeReportText('leak <｜DSML｜calls>'), false)
  assert.equal(isSafeReportText('leak <| DSML|>'), false)

  const fallback = formatFallbackReport([
    { projectName: 'proj\x00\x1f' + 'x'.repeat(100), title: '\n\t', eventKind: 'held', reason: 'waiting_edit' },
    { projectName: 'p', title: 't', eventKind: 'failed', reason: 'wake_failed' },
    { projectName: 'p', title: 't', eventKind: 'needs_attention', pendingKinds: ['question', 'approval'], pendingCount: 2 },
    { projectName: 'p', title: 't', eventKind: 'unknown' },
    { projectName: 'p', title: 't', eventKind: 'completed', hasFinalReply: false },
  ])
  assert.doesNotMatch(fallback, /[\x00-\x1f\x7f-\x9f](?<!\n)/)
  assert.match(fallback, /因正在编辑而被暂停/)
  assert.match(fallback, /未能自动续跑/)
  assert.match(fallback, /待回答、待批准，共 2 项/)
  assert.match(fallback, /无法确认结果/)
  assert.match(fallback, /没有可核实的最终答复/)
})

test('chat-memory createPrivateToolFilter oracle：混合工具仅剔除私有调用与对应结果且不修改原对象', () => {
  const rng = makeRng(SEED ^ 0x303)
  const owned = new Set([EPISODES.workTool, 'memory_search', 'work_session_create'])
  for (let trial = 0; trial < 200; trial += 1) {
    const filter = createPrivateToolFilter(name => owned.has(name))
    const oraclePrivate = new Set()
    const steps = randInt(rng, 1, 15)
    for (let s = 0; s < steps; s += 1) {
      let msg
      const kind = randInt(rng, 0, 4)
      if (kind === 0) {
        msg = { role: 'user', content: 'hi' }
      } else if (kind === 1) {
        const calls = Array.from({ length: randInt(rng, 1, 4) }, (_, idx) => ({
          id: trial % 5 === 0 ? s * 10 + idx : `c_${s}_${idx}`,
          type: 'function',
          function: { name: pick(rng, ['echo', 'memory_search', EPISODES.workTool, 'work_session_create', 'diary']), arguments: '{}' },
        }))
        msg = { role: 'assistant', content: 'thinking', tool_calls: calls }
      } else if (kind === 2) {
        const row = randInt(rng, 0, s)
        const idx = randInt(rng, 0, 3)
        msg = { role: 'tool', tool_call_id: trial % 5 === 0 ? row * 10 + idx : `c_${row}_${idx}`, content: 'res' }
      } else if (kind === 3) {
        msg = { role: 'tool', tool_call_id: 0, content: 'num-zero' }
      } else {
        msg = null
      }
      const frozen = msg ? structuredClone(msg) : null
      const actual = filter(msg)
      let expected = null
      if (frozen) {
        if (frozen.role === 'tool' && oraclePrivate.delete(frozen.tool_call_id)) {
          expected = null
        } else if (!frozen.tool_calls?.length) {
          expected = frozen
        } else {
          const kept = frozen.tool_calls.filter(c => {
            if (!owned.has(c.function.name)) return true
            oraclePrivate.add(c.id)
            return false
          })
          expected = !kept.length ? null : kept.length === frozen.tool_calls.length ? frozen : { ...frozen, content: null, tool_calls: kept }
        }
      }
      assert.deepEqual(actual, expected, `trial ${trial} step ${s}`)
      if (msg && frozen) assert.deepEqual(msg, frozen, 'must not mutate caller message')
    }
  }
})

test('chat-work 桥与 turnWorkHandoff 状态机：读超时不锁写、写未知锁全写、撤权遮蔽与定时校验', async () => {
  const s1 = 's_' + '1'.repeat(16)
  const s2 = 's_' + '2'.repeat(16)
  const p1 = 'p_' + 'a'.repeat(16)
  const sp1 = 'sp_' + 'b'.repeat(24)

  // 1. send returning false is WORK_UNAVAILABLE (not OUTCOME_UNKNOWN); throwing on write IS OUTCOME_UNKNOWN.
  let sendBehavior = 'false'
  const bridge = createWorkHandoffBridge({
    isEnabled: () => true,
    timeoutMs: 25,
    send() {
      if (sendBehavior === 'false') return false
      if (sendBehavior === 'throw') throw new Error('pipe down')
      if (sendBehavior === 'drop') return true
      return true
    },
  })
  const abort = new AbortController()
  const turn = turnWorkHandoff({
    bridge,
    origin: { sessionId: 'desktop', epoch: 'ep', messageId: 'm1' },
    signal: abort.signal,
    enabled: () => true,
  })
  const falseRes = await turn.execute('work_session_create', { projectRef: p1, text: 'x' })
  assert.equal(falseRes.error.code, 'WORK_UNAVAILABLE')
  assert.equal(falseRes.status, undefined)

  sendBehavior = 'drop'
  assert.equal((await turn.execute('work_session_settle_preview', { sessionRefs: [s1] })).error.code, 'WORK_TIMEOUT')
  sendBehavior = 'throw'
  const unknownRes = await turn.execute('work_session_send', { sessionRef: s1, text: 'x', itemIndex: 1 })
  assert.equal(unknownRes.status, 'unknown')
  assert.equal(unknownRes.error.code, 'OUTCOME_UNKNOWN')
  // Different op, different target, different itemIndex are ALL blocked for writes after unknown write.
  sendBehavior = 'false'
  assert.equal((await turn.execute('work_session_create', { projectRef: p1, text: 'y', itemIndex: 2 })).error.code, 'OUTCOME_UNKNOWN')
  assert.equal((await turn.execute('work_session_settle', { previewId: sp1, sessionRefs: [s2], itemIndex: 3 })).error.code, 'OUTCOME_UNKNOWN')
  // Read stays allowed.
  assert.equal((await turn.execute('work_project_list', {})).error.code, 'WORK_UNAVAILABLE')
  bridge.close()

  // 2. Revocation mid-flight hides successful read data; schedule non-unknown error frees itemIndex while unknown locks it.
  let enabled = true
  let scheduleMode = 'validation'
  let resolveRead
  const bridge2 = createWorkHandoffBridge({
    isEnabled: () => true,
    send(frame) {
      if (frame.op === 'project_list') {
        resolveRead = () => bridge2.receive({ type: 'work.handoff.result', requestId: frame.requestId, ok: true, data: { secret: true } })
        return true
      }
      queueMicrotask(() => bridge2.receive({ type: 'work.handoff.result', requestId: frame.requestId, ok: true, data: { ok: true } }))
      return true
    },
  })
  const turn2 = turnWorkHandoff({
    bridge: bridge2,
    origin: { sessionId: 'desktop', epoch: 'ep', messageId: 'm2' },
    signal: new AbortController().signal,
    enabled: () => enabled,
    ownerText: '明天上午10点帮我在工作台项目安排一个构建任务',
    schedule: {
      enabled: () => enabled,
      async create() {
        if (scheduleMode === 'validation') throw Object.assign(new Error('bad'), { code: 'VALIDATION' })
        if (scheduleMode === 'ok') return { ok: true, scheduled: true }
        throw new Error('boom')
      },
    },
  })
  const readPromise = turn2.execute('work_project_list', {})
  enabled = false
  resolveRead()
  assert.equal((await readPromise).error.code, 'HANDOFF_DISABLED')
  enabled = true
  assert.equal((await turn2.execute('work_schedule_create', { projectRef: p1, title: 't', prompt: 'p', recurrence: 'daily', at: '10:00' })).error.code, 'VALIDATION')
  scheduleMode = 'ok'
  assert.equal((await turn2.execute('work_schedule_create', { projectRef: p1, title: 't', prompt: 'p', recurrence: 'daily', at: '10:00' })).ok, true)
  assert.equal((await turn2.execute('work_schedule_create', { projectRef: p1, title: 't', prompt: 'p', recurrence: 'daily', at: '10:00' })).error.code, 'DUPLICATE')
  scheduleMode = 'unknown'
  assert.equal((await turn2.execute('work_schedule_create', { projectRef: p1, title: 't', prompt: 'p', recurrence: 'daily', at: '10:00', itemIndex: 2 })).error.code, 'OUTCOME_UNKNOWN')
  assert.equal((await turn2.execute('work_session_create', { projectRef: p1, text: 'blocked' })).error.code, 'OUTCOME_UNKNOWN')
  bridge2.close()
})

test('work-report 协调器属性：queuedRefs/queuedKeys 索引一致、FIFO 上限、LRU、撤权清空与 markReadReported', async () => {
  const rng = makeRng(SEED ^ 0x404)
  const limits = DESKTOP.work.companion
  const listeners = new Map()
  let enabled = true
  let activeSession = 'desktop'
  let readMode = 'deliver'
  let deliverMode = 'ok'
  const delivered = []

  const runtime = {
    sessionId: 'desktop',
    isRunning: () => false,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    async deliverReport(_sid, input) {
      if (deliverMode === 'busy') return { ok: false, error: 'agent-busy' }
      if (deliverMode === 'already-visible') return { ok: false, error: 'already-visible' }
      if (!input.canCommit()) return { ok: false, error: 'revoked' }
      delivered.push(input.reportKeys)
      if (deliverMode === 'ok-once') deliverMode = 'busy'
      return { ok: true, messageId: `msg_${delivered.length}` }
    },
  }
  const bridge = {
    async read(reportRef) {
      if (readMode === 'stale') return { ok: false, error: { code: 'STALE_REPORT', message: 'stale' } }
      return { ok: true, data: { deliver: true, projectName: 'P', title: reportRef, eventKind: 'completed', status: 'completed', hasFinalReply: false } }
    },
    receive: () => false,
    abortAll() {},
    close() {},
  }
  const coord = createWorkReportCoordinator({
    runtime,
    bridge,
    isEnabled: () => enabled,
    getActiveSessionId: () => activeSession,
    coalesceMs: 10000,
    retryDelayMs: 10000,
  })

  const makeEv = i => {
    const h = i.toString(16).padStart(24, '0')
    return { type: 'work.report.event', reportRef: 'rr_' + h, sessionKey: 'sk_' + h, turnKey: 'tk_' + h, itemKey: 'ik_' + h, eventKind: 'completed', version: 1 }
  }

  // Fill beyond maxReportQueue, verify evicted oldest item can be re-enqueued (proves index stayed in sync!).
  for (let i = 1; i <= limits.maxReportQueue + 10; i += 1) {
    assert.equal(coord.enqueue(makeEv(i)), true)
  }
  assert.equal(coord.pendingCount(), limits.maxReportQueue)
  // Latest is still in queue -> duplicate rejected.
  assert.equal(coord.enqueue(makeEv(limits.maxReportQueue + 10)), false)
  // Oldest evicted (1) is no longer queued -> accepted again!
  assert.equal(coord.enqueue(makeEv(1)), true)
  assert.equal(coord.pendingCount(), limits.maxReportQueue)

  // markReadReported removes matching queued item and remembers it permanently (until LRU eviction).
  const markedEv = makeEv(limits.maxReportQueue + 10)
  coord.markReadReported([{ sessionKey: markedEv.sessionKey, turnKey: markedEv.turnKey, eventKind: 'completed' }])
  assert.equal(coord.enqueue(markedEv), false)

  // Agent-busy keeps batch at front of queue for retry, keeping index consistent.
  deliverMode = 'busy'
  const beforeBusy = coord.pendingCount()
  await coord.flush()
  assert.equal(coord.pendingCount(), beforeBusy)

  // Normal flush delivers one batch and marks seen; ok-once flips to busy so subsequent auto-drain re-queues cleanly.
  deliverMode = 'ok-once'
  await coord.flush()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(delivered.length, 1)
  assert.equal(coord.pendingCount(), beforeBusy - limits.maxReportBatch)

  // Missing active session drops remaining queue rather than guessing.
  activeSession = null
  await coord.flush()
  assert.equal(coord.pendingCount(), 0)
  activeSession = 'desktop'
  assert.equal(coord.enqueue(makeEv(9001)), true)
  coord.revoke()
  assert.equal(coord.pendingCount(), 0)
  assert.equal(coord.enqueue(makeEv(9001)), true)
  coord.close()
  assert.equal(coord.enqueue(makeEv(9002)), false)
  assert.ok(rng() >= 0)
})

test('fish-runtime 属性：sanitizeAssistantText / repairToolPairs / loopbackRejection / registry oracle / sourceRef', async () => {
  const rng = makeRng(SEED ^ 0x505)

  // 1. sanitizeAssistantText matches independent oracle across random DSML fragments and streaming tails.
  const dsmlFrags = [
    '', ' ', '  ', 'hello ', '<', '<|', '<｜', '<｜D', '<｜DS', '<｜DSM', '<｜DSML', '<｜DSML｜',
    '<｜｜DSML｜｜ calls>', '</｜｜DSML｜｜ calls>', '<｜DSML｜invoke name="x">', '</｜DSML｜invoke>',
    '<｜DSML｜function_calls>', '</｜DSML｜function_calls>', '<|DSML|tag>', '</|DSML|tag>',
    '正文', 'a < b', 'a | b', 'a ｜ b',
  ]
  for (let i = 0; i < 200; i += 1) {
    const text = Array.from({ length: randInt(rng, 0, 6) }, () => pick(rng, dsmlFrags)).join('')
    for (const streaming of [false, true]) {
      assert.equal(sanitizeAssistantText(text, { streaming }), oracleSanitize(text, { streaming }), `dsml ${i} streaming=${streaming} ${JSON.stringify(text)}`)
    }
  }

  // 2. repairToolPairs invariant & oracle.
  for (let i = 0; i < 200; i += 1) {
    const msgs = []
    const len = randInt(rng, 0, 20)
    for (let j = 0; j < len; j += 1) {
      const role = pick(rng, ['user', 'assistant', 'tool'])
      if (role === 'assistant' && rng() < 0.6) {
        const calls = Array.from({ length: randInt(rng, 1, 3) }, (_, k) => ({ id: `id_${j}_${k}` }))
        msgs.push({ role: 'assistant', content: null, tool_calls: calls })
      } else if (role === 'tool') {
        msgs.push({ role: 'tool', tool_call_id: `id_${randInt(rng, 0, j)}_${randInt(rng, 0, 2)}`, content: 'v' + j })
      } else {
        msgs.push({ role, content: 'm' + j })
      }
    }
    const out = repairToolPairs(msgs)
    for (let k = 0; k < out.length; k += 1) {
      const m = out[k]
      if (m.role === 'tool') assert.fail('orphan tool reached top-level output')
      if (m.role === 'assistant' && m.tool_calls?.length) {
        for (let c = 0; c < m.tool_calls.length; c += 1) {
          const resp = out[++k]
          assert.equal(resp?.role, 'tool')
          assert.equal(resp?.tool_call_id, m.tool_calls[c].id)
        }
      }
    }
  }

  // 3. loopbackRejection matrix.
  for (const [host, origin, rejected] of [
    ['127.0.0.1:8080', undefined, false],
    ['localhost:3000', 'http://localhost:3000', false],
    ['[::1]:9000', 'http://[::1]:9000', false],
    ['127.0.0.1:8080', 'null', false],
    ['127.0.0.1.evil.com', undefined, true],
    ['evil.com', undefined, true],
    ['127.0.0.1:8080', 'https://evil.com', true],
    ['127.0.0.1:8080', 'not-a-url', true],
  ]) {
    assert.equal(loopbackRejection({ headers: { host, ...(origin ? { origin } : {}) } }) === 403, rejected, `${host} / ${origin}`)
  }

  // 4. createDesktopRegistry exact/prefix route overlap & stale disposer safety oracle.
  const registry = createDesktopRegistry()
  const modelRoutes = []
  const disposers = []
  const pathPool = ['/a', '/a/', '/a/b', '/a/b/', '/a/bc', '/b', '/c/', '/c/d']
  for (let step = 0; step < 150; step += 1) {
    const op = randInt(rng, 0, 2)
    if (op === 0 || !disposers.length) {
      const kind = pick(rng, ['exact', 'prefix'])
      const path = pick(rng, pathPool)
      const handler = () => path
      const overlaps = modelRoutes.some(r => r.path === path || (r.kind === 'prefix' && path.startsWith(r.path)) || (kind === 'prefix' && r.path.startsWith(path)))
      if (overlaps) {
        assert.throws(() => registry.routes.register({ kind, path, handler }), /OVERLAPPING_ROUTE/)
      } else {
        const stop = registry.routes.register({ kind, path, handler })
        const rec = { kind, path, handler }
        modelRoutes.push(rec)
        disposers.push({ stop, rec })
      }
    } else {
      const idx = randInt(rng, 0, disposers.length - 1)
      const { stop, rec } = disposers[idx]
      stop()
      const mIdx = modelRoutes.indexOf(rec)
      if (mIdx >= 0) modelRoutes.splice(mIdx, 1)
    }
    for (const p of ['/a', '/a/b', '/a/bc', '/a/x', '/b', '/c/d', '/z']) {
      const expected = modelRoutes.find(r => (r.kind === 'prefix' ? p.startsWith(r.path) : p === r.path))?.handler ?? null
      assert.equal(registry.routes.match(p), expected, `step ${step} path ${p}`)
    }
  }
  await registry.close()

  // 5. FishRuntime invariants: sourceRef.seq matches entries, report excludes turnMessageId, target validation.
  const dir = mkdtempSync(join(tmpdir(), 'cf-b7-prop-'))
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    sendTurn: async text => ({ text: `答:${text}` }),
  })
  try {
    const oldEpoch = runtime.epoch
    assert.equal(validateSessionTarget(runtime.sessionId, runtime.epoch, { epoch: 'wrong' })?.code, 'STALE_EPOCH')
    assert.equal(validateSessionTarget(runtime.sessionId, runtime.epoch, { sessionId: 'wrong' })?.code, 'STALE_SESSION')
    await runtime.send('你好')
    await runtime.deliverReport(runtime.sessionId, {
      promptText: '汇报素材',
      fallbackText: '汇报兜底',
      reportKeys: ['k1'],
    })
    const entries = runtime.getEntries()
    for (const msg of runtime.getMessages()) {
      if (msg.role === 'fish') {
        assert.equal(msg.sourceRef?.sessionId, runtime.sessionId)
        assert.equal(entries[msg.sourceRef.seq]?.id, msg.id)
        assert.equal(visibleAssistantText(entries[msg.sourceRef.seq]), msg.text)
        const isReport = entries[msg.sourceRef.seq]?.source?.kind === DESKTOP.work.companion.reportSourceKind
        assert.equal(Boolean(msg.turnMessageId), !isReport)
      }
    }
    runtime.reset()
    assert.notEqual(runtime.epoch, oldEpoch)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chat-compaction summarizeHistory：仅在溢出时于 user 边界二分并顺序串联 previous', async () => {
  const messages = [
    { role: 'user', content: 'u0' },
    { role: 'assistant', content: 'a0' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a2' },
  ]
  const calls = []
  const fetchOverflow = async () => new Response(JSON.stringify({ error: { message: 'context_length_exceeded' } }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  })
  // Simulate HTTP 400 overflow directly through summarizeHistory with a custom loadSdk that sets diagnostics via fetch.
  const summary = await summarizeHistory(messages, {
    provider: { id: 'p', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' },
    fetchImpl: fetchOverflow,
    signal: new AbortController().signal,
    loadSdk: async () => ({
      runAgentLoop: async () => {},
      streamResponsesSimple: () => { throw new Error('unused') },
      streamSimple: (_model, ctx, opts) => {
        const payload = JSON.parse(ctx.messages[1].content)
        calls.push({ previous: payload.previous, items: payload.messages.map(m => m.content) })
        const shouldOverflow = payload.messages.length > 2
        const text = `[${payload.previous}|${payload.messages.map(m => m.content).join(',')}]`
        return {
          async *[Symbol.asyncIterator]() {
            if (shouldOverflow) await opts.fetch('http://127.0.0.1:1/v1/chat/completions', {})
            else yield { type: 'text_delta', delta: text }
          },
          async result() {
            return shouldOverflow
              ? { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'boom' }
              : { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }
          },
        }
      },
    }),
  })
  assert.equal(summary, '[[[|u0,a0]|u1,a1]|u2,a2]')
  assert.equal(calls.length, 5)
})

test('pi-host readAssistantText 属性：任意分片切分（含 CRLF）、compaction 清基线与 forbidTools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-b7-pihost-'))
  try {
    const makeHost = (chunks, extra = {}) => createPiHost({
      sessionDir: dir,
      spawnImpl() {
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => { child.emit('close', 0); return true }
        child.stdin.once('data', () => {
          queueMicrotask(() => {
            for (const c of chunks) child.stdout.write(c)
          })
        })
        return child
      },
      ...extra,
    })

    const fullPayload = [
      JSON.stringify({ type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '分段回复OK' }] } }),
      JSON.stringify({ type: 'agent_settled', aborted: false }),
      '',
    ].join('\r\n')
    const rng = makeRng(SEED ^ 0x606)
    const parts = []
    for (let pos = 0; pos < fullPayload.length;) {
      const step = randInt(rng, 1, 13)
      parts.push(fullPayload.slice(pos, pos + step))
      pos += step
    }
    const res = await makeHost(parts).send('hello', { sessionId: 'p1' })
    assert.equal(res.text, '分段回复OK')

    const reportHost = makeHost([
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] } }) + '\n',
    ])
    await assert.rejects(() => reportHost.send('report', { reportPrompt: 'isolated' }), /REPORT_TOOLS_DISABLED/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chat-http 实时 getter 与方法拒绝：reset 后旧 epoch 被拒绝，非法方法返回 405，SSE 关闭幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-b7-http-'))
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    sendTurn: async text => ({ text: `ok:${text}` }),
  })
  const dispose = registerChatRoutes(runtime, { routes: runtime.routes })
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const handler = runtime.routes.match(pathname)
    if (!handler) { res.writeHead(404); res.end(); return }
    Promise.resolve(handler(req, res))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal((await fetch(base + DESKTOP.routes.chat, { method: 'POST' })).status, 405)
    assert.equal((await fetch(base + DESKTOP.routes.chatSend, { method: 'GET' })).status, 405)
    const before = await (await fetch(base + DESKTOP.routes.chat)).json()
    const turnRes = await (await fetch(base + DESKTOP.routes.turn, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '同步一轮', sessionId: before.sessionId, epoch: before.epoch }),
    })).json()
    assert.deepEqual(turnRes, { ok: true, text: 'ok:同步一轮' })
    // 178f1e9. Client correlation IDs are normalized in memory only.
    const rng = makeRng(0x178f1e9)
    for (let i = 0; i < 24; i++) {
      const id = 'AAAAAAAA-BBBB-4CCC-8DDD-' + Array.from({ length: 12 }, () => pick(rng, 'ABCDEF0123456789')).join('')
      const clientMessageId = [id, id.toLowerCase(), id.slice(1), id + '!', { id }, null][i % 6]
      const response = await fetch(base + DESKTOP.routes.chatSend, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'local-' + i, clientMessageId, sessionId: before.sessionId, epoch: before.epoch }),
      })
      assert.equal(response.status, 202)
      const { messageId } = await response.json()
      const message = runtime.getMessages().find(item => item.id === messageId)
      assert.equal(message.role, 'user')
      assert.equal(message.text, 'local-' + i)
      assert.equal(message.clientMessageId, i % 6 < 2 ? id.toLowerCase() : undefined)
      assert.ok(!readFileSync(join(dir, 's.json'), 'utf8').includes('clientMessageId'))
    }
    const resetRes = await fetch(base + DESKTOP.routes.chatReset, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: before.sessionId, epoch: before.epoch }),
    })
    assert.equal(resetRes.status, 200)
    const staleRes = await fetch(base + DESKTOP.routes.chatSend, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '旧会话', sessionId: before.sessionId, epoch: before.epoch }),
    })
    assert.equal(staleRes.status, 409)
    assert.equal((await staleRes.json()).code, 'STALE_EPOCH')

    // SSE immediate snapshot + clean cancel
    const sse = await fetch(base + DESKTOP.routes.chatStream)
    const reader = sse.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    assert.match(first, /^data: \{"ok":true,/)
    await reader.cancel()
  } finally {
    dispose()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fish-runtime getMessages 时区/旧库时间/多实例/快照隔离属性（含环境恢复）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-b7-tz-'))
  const hasOriginalTz = Object.hasOwn(process.env, 'TZ')
  const originalTz = process.env.TZ
  const OriginalDateTimeFormat = Intl.DateTimeFormat
  const legacyValues = [
    { id: 't-null', at: null },
    { id: 't-undef' },
    { id: 't-empty', at: '' },
    { id: 't-bad', at: 'not-a-date' },
    { id: 't-false', at: false },
    { id: 't-true', at: true },
    { id: 't-zero', at: 0 },
    { id: 't-num', at: 1700000000000 },
    { id: 't-iso1', at: '2026-12-31T01:02:03.000Z' },
    { id: 't-iso2', at: '2026-12-31T15:59:59.000Z' },
    { id: 't-arr', at: ['2026-06-15T12:30:00.000Z'] },
    { id: 't-obj', at: {} },
  ]
  const makeEntries = prefix => legacyValues.map((item, idx) => ({
    id: `${prefix}-${item.id}`,
    ...(Object.hasOwn(item, 'at') ? { at: item.at } : {}),
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `msg-${prefix}-${idx}`,
    visible: true,
  }))
  const fileA = join(dir, 'a.json')
  const fileB = join(dir, 'b.json')
  writeFileSync(fileA, JSON.stringify({ version: 1, sessionId: DESKTOP.sessionId, epoch: 'ep-a', createdAt: '2026-12-01T00:00:00.000Z', entries: makeEntries('a') }))
  writeFileSync(fileB, JSON.stringify({ version: 1, sessionId: DESKTOP.sessionId, epoch: 'ep-b', createdAt: '2026-12-01T00:00:00.000Z', entries: makeEntries('b') }))

  let releaseStream
  const rtA = createFishRuntime({
    sessionFile: fileA,
    executeTurn: async turn => {
      turn.onDelta('流式', '流式草稿')
      await new Promise(resolve => { releaseStream = resolve })
      turn.onMessage({ role: 'assistant', content: '完成' })
      return { text: '完成', steps: 1 }
    },
    getProvider: () => ({ id: 'p', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
  })
  const rtB = createFishRuntime({ sessionFile: fileB })
  const setTz = tz => {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
  const oracleTime = (rawAt, explicitZone) => {
    try {
      const d = new Date(rawAt)
      if (Number.isNaN(d.getTime())) return 'Invalid Date'
      return new OriginalDateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, ...(explicitZone ? { timeZone: explicitZone } : {}) }).format(d)
    } catch {
      return ''
    }
  }
  const assertMatchesZone = (messages, prefix, explicitZone) => {
    for (let i = 0; i < legacyValues.length; i += 1) {
      const item = legacyValues[i]
      const msg = messages.find(m => m.id === `${prefix}-${item.id}`)
      assert.ok(msg, `missing ${prefix}-${item.id}`)
      assert.equal(msg.time, oracleTime(item.at, explicitZone), `${prefix}-${item.id} tz=${String(explicitZone ?? process.env.TZ)}`)
    }
  }
  try {
    // 1. Start a live streaming draft on rtA while verifying multiple instances across TZ changes.
    const sendPromise = rtA.send('hello')
    for (let i = 0; i < 50 && !releaseStream; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(releaseStream, 'streaming turn must start')

    for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York', '', undefined]) {
      setTz(tz)
      const msgsA = rtA.getMessages()
      const msgsB = rtB.getMessages()
      assertMatchesZone(msgsA, 'a')
      assertMatchesZone(msgsB, 'b')
      const streamRow = msgsA.find(m => m.id === 'streaming')
      assert.ok(streamRow, 'streaming row expected')
      assert.equal(streamRow.time, oracleTime(Date.now()), `streaming time mismatch for tz=${String(tz)}`)
    }

    // 2. Simulate OS default timezone shifting even when process.env.TZ stays identical (unset / '').
    for (const envTz of [undefined, '']) {
      setTz(envTz)
      for (const fakeZone of ['UTC', 'Asia/Tokyo']) {
        Intl.DateTimeFormat = function PatchedDateTimeFormat(locales, options) {
          return new OriginalDateTimeFormat(locales, { ...options, timeZone: options?.timeZone ?? fakeZone })
        }
        const msgsA = rtA.getMessages()
        assertMatchesZone(msgsA, 'a', fakeZone)
        const streamRow = msgsA.find(m => m.id === 'streaming')
        assert.ok(streamRow)
        assert.equal(streamRow.time, oracleTime(Date.now(), fakeZone), `fakeZone=${fakeZone} envTz=${String(envTz)}`)
      }
      Intl.DateTimeFormat = OriginalDateTimeFormat
    }

    // 3. Mutating returned snapshots (array, message object, sourceRef) must not pollute later reads.
    setTz('UTC')
    const snap1 = rtB.getMessages()
    const beforeLen = snap1.length
    const firstFish = snap1.find(m => m.role === 'fish')
    assert.ok(firstFish?.sourceRef)
    const origId = firstFish.id
    const origTime = firstFish.time
    const origSeq = firstFish.sourceRef.seq
    firstFish.time = 'POISONED'
    firstFish.text = 'POISONED'
    firstFish.sourceRef.seq = 999999
    snap1.push({ id: 'injected', role: 'fish', text: 'bad', time: '00:00' })
    const snap2 = rtB.getMessages()
    assert.equal(snap2.length, beforeLen)
    const againFish = snap2.find(m => m.id === origId)
    assert.equal(againFish?.time, origTime)
    assert.equal(againFish?.sourceRef?.seq, origSeq)
    assert.notEqual(againFish?.text, 'POISONED')

    releaseStream()
    await sendPromise
  } finally {
    Intl.DateTimeFormat = OriginalDateTimeFormat
    if (hasOriginalTz) process.env.TZ = originalTz
    else delete process.env.TZ
    if (releaseStream) releaseStream()
    await rtA.close()
    await rtB.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
