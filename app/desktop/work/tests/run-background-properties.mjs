// Fixed-seed generative property tests for the background, cross-agent, and follow-up modules.
// Uses independent in-test oracles only; never depends on .ai baselines, real user data, or network.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { openDatabase } from '../database.ts'
import { installHistoryViews } from '../forks.ts'
import { backgroundGroup, backgroundQueue } from '../background.ts'
import {
  classifyProgressUpdate,
  continuation,
  evaluateBackgroundMonitor,
  monitorPrompt,
  monitorRetryDelayMs,
} from '../algorithms/background.ts'
import { followUps } from '../follow-ups.ts'
import { agentReader, recordAgents } from '../agent-threads.ts'
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId, isValidAgentAvatarId, pickNextAgentAvatar } from '../algorithms/agent-avatars.ts'
import { normalizeAgentRole } from '../algorithms/agent-routing.ts'
import {
  buildReportEventFrame,
  deriveBackgroundWakeSource,
  deriveOpaqueReportKey,
  validateReportReadEnvelope,
} from '../algorithms/companion-report.ts'

function createRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6D2B79F5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    bool(prob = 0.5) {
      return this.next() < prob
    },
    pick(list) {
      return list[Math.floor(this.next() * list.length)]
    },
    shuffle(list) {
      const copy = [...list]
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(this.next() * (i + 1))
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
      }
      return copy
    },
  }
}

function makeTempDb(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const database = openDatabase(dir)
  t.after(() => {
    database.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  return database
}

function seedThread(db, projectId, threadId, turnId, provider = 'codex', model = 'm1', effort = 'high') {
  const ts = new Date().toISOString()
  db.prepare('INSERT OR IGNORE INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)')
    .run(projectId, projectId, '/tmp/' + projectId, 'dev-' + projectId, 'ino-' + projectId)
  db.prepare('INSERT OR IGNORE INTO thread(id,projectId,provider,instanceId,model,effort,draft,turnId,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(threadId, projectId, provider, provider, model, effort, '', turnId, ts)
  db.prepare('UPDATE thread SET turnId=?,updatedAt=? WHERE id=?').run(turnId, ts, threadId)
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,instanceId,status,error,source,startedAt,updatedAt) VALUES(?,?,?,?,?,'running','','workbench',?,?)")
    .run(turnId, threadId, 'in-' + turnId, provider, provider, ts, ts)
}

function createManualClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance(ms) { now += ms },
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
}

function oraclePickNextAvatar(recentAvatars, pool) {
  const allowed = Array.isArray(pool) && pool.length ? pool : AGENT_AVATAR_IDS
  const firstIndex = new Map()
  for (let i = 0; i < recentAvatars.length; i++) {
    const id = recentAvatars[i]
    if (allowed.includes(id) && !firstIndex.has(id)) firstIndex.set(id, i)
  }
  const unused = allowed.filter(id => !firstIndex.has(id))
  if (unused.length > 0) return { kind: 'unused', unused }
  let best = allowed[0]
  let bestRank = -1
  for (const id of allowed) {
    const rank = firstIndex.get(id)
    if (rank > bestRank) {
      bestRank = rank
      best = id
    }
  }
  return { kind: 'lru', expected: best }
}

function oracleLastNonEmptyLine(text) {
  if (typeof text !== 'string' || !text) return ''
  const lines = text.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim()
    if (trimmed) return trimmed
  }
  return ''
}

test('property: backgroundQueue partial wake failure preserves surviving tasks, isolates threads, and never replays failed wake results', async t => {
  const rng = createRng(0xB4C6_0001)
  for (let trial = 0; trial < 40; trial++) {
    const { db, transaction } = makeTempDb(t, `cf-bgprop-${trial}-`)
    const clock = createManualClock(1_000_000 + trial * 1000)
    const threadCount = rng.int(1, 3)
    const live = new Map()
    const wakeAttempts = []
    const wakeResults = []
    const finishedTurns = []
    const reportEvents = []
    const notices = []
    let failNextWake = rng.bool(0.7)
    let failAllWakes = !failNextWake && rng.bool(0.3)
    let wakeSeq = 0

    const setStatus = db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?')
    const queue = backgroundQueue({
      db,
      transaction,
      live,
      runner: { background: () => true, release: () => {} },
      start(input, _bg, identity, source) {
        const idx = wakeAttempts.length
        wakeAttempts.push({ threadId: input.threadId, draft: input.draft, source, identity })
        if (failAllWakes) {
          wakeResults[idx] = 'rejected'
          throw new Error('resume_rejected_perm')
        }
        if (failNextWake) {
          failNextWake = false
          wakeResults[idx] = 'rejected'
          throw new Error('resume_rejected_once')
        }
        const wakeId = `wake-${trial}-${++wakeSeq}`
        const ts = new Date(clock.now()).toISOString()
        db.prepare("INSERT INTO turn(id,threadId,inputId,provider,instanceId,status,error,source,startedAt,updatedAt) VALUES(?,?,?,?,?,'completed','',?,?,?)")
          .run(wakeId, input.threadId, input.inputId, identity?.provider ?? 'codex', identity?.instanceId ?? 'codex', source, ts, ts)
        db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(wakeId, input.threadId)
        wakeResults[idx] = 'accepted'
        return { turnId: wakeId, afterCommit() {} }
      },
      push: () => {},
      notice: level => notices.push(level),
      setStatus,
      onFinish(task, status) {
        finishedTurns.push({ threadId: task.threadId, turnId: task.turnId, status })
      },
      onReportEvent(event) { reportEvents.push(event) },
      clock,
    })

    // Seed threads with 1..3 retained tasks, each holding 1..3 subtasks.
    const modelThreads = new Map()
    const allSubtasks = []
    for (let th = 0; th < threadCount; th++) {
      const threadId = `th-${trial}-${th}`
      const projectId = `proj-${trial}-${th}`
      const taskCount = rng.int(1, 2)
      const tasks = []
      for (let tk = 0; tk < taskCount; tk++) {
        const turnId = `turn-${trial}-${th}-${tk}`
        seedThread(db, projectId, threadId, turnId)
        const source = rng.pick(['companion', 'workbench'])
        db.prepare('UPDATE turn SET source=? WHERE id=?').run(source, turnId)
        const group = backgroundGroup(() => queue.schedule(), { clock })
        const subCount = tk === 0 && th === 0 && trial < 10 ? 3 : rng.int(1, 3)
        const subIds = []
        for (let s = 0; s < subCount; s++) {
          const agentId = `agt_${String(th).padStart(2, '0')}${String(tk).padStart(2, '0')}${String(s).padStart(28, '0')}`
          group.observe({
            type: 'agent', agentId, instanceId: 'codex', model: 'm1',
            name: `sub-${s}`, status: 'running', helper: true, awaited: true,
          }, `msg-${turnId}-${s}`, {})
          const sub = { threadId, turnId, source, group, agentId, marker: `MARK_${th}_${tk}_${s}`, done: false }
          subIds.push(sub)
          allSubtasks.push(sub)
        }
        const task = {
          threadId, turnId, background: group, projectId, source,
          provider: 'codex', instanceId: 'codex', model: 'm1', effort: 'high',
          plan: { row: { id: null } },
        }
        assert.equal(queue.retain(task, { sessionId: `sess-${th}`, provider: 'codex', instanceId: 'codex' }), true)
        tasks.push({ task, turnId, source, group, subs: subIds, stopCalls: 0 })
      }
      modelThreads.set(threadId, tasks)
    }

    // Track per-thread stop invocations on surviving tasks.
    const stoppedMarkers = new Set()
    for (const sub of allSubtasks) {
      const item = sub.group.items.get('agent:' + sub.agentId)
      const origStop = item.stop
      item.stop = () => {
        stoppedMarkers.add(sub.marker)
        origStop?.()
      }
    }

    const order = rng.shuffle(allSubtasks)
    const deliveredMarkers = new Set()
    const failedWakeMarkers = new Set()

    for (const sub of order) {
      const discard = rng.bool(0.15)
      const beforeAttempts = wakeAttempts.length
      sub.done = true
      sub.group.observe({
        type: 'agent', agentId: sub.agentId, instanceId: 'codex', model: 'm1',
        name: 'sub', status: 'completed', helper: true, awaited: true,
        output: sub.marker, ...(discard && { discard: true }),
      }, `msg-${sub.turnId}-${sub.agentId}`, {})
      await flushImmediate()
      await flushImmediate()

      // Every non-done subtask on ANY thread must remain untouched and never stopped.
      for (const other of allSubtasks) {
        if (!other.done) {
          assert.equal(stoppedMarkers.has(other.marker), false, `surviving subtask ${other.marker} must never be stopped`)
          assert.equal(other.group.items.has('agent:' + other.agentId), true, `surviving subtask ${other.marker} must remain live`)
        }
      }

      // Check wake attempts produced by this completion.
      const newAttempts = wakeAttempts.slice(beforeAttempts)
      if (discard) {
        assert.equal(newAttempts.length, 0, 'discarded result must not trigger wake')
      } else {
        assert.equal(newAttempts.length, 1, `non-discarded completion ${sub.marker} should attempt exactly one wake`)
        const attempt = newAttempts[0]
        const outcome = wakeResults[beforeAttempts]
        assert.equal(attempt.threadId, sub.threadId)
        assert.equal(attempt.draft.includes(sub.marker), true, `wake must contain ${sub.marker}`)
        assert.equal(attempt.source, sub.source, 'single-completion wake source must match task source')
        assert.equal(deliveredMarkers.has(sub.marker), false)
        assert.equal(failedWakeMarkers.has(sub.marker), false)
        // Cross-thread isolation: wake draft must only carry markers from its own thread.
        for (const other of allSubtasks) {
          if (other.threadId !== attempt.threadId) {
            assert.equal(attempt.draft.includes(other.marker), false, `thread ${attempt.threadId} wake leaked ${other.marker}`)
          }
          if (deliveredMarkers.has(other.marker) || failedWakeMarkers.has(other.marker)) {
            assert.equal(attempt.draft.includes(other.marker), false, `previous result ${other.marker} must never be replayed`)
          }
        }
        if (outcome === 'accepted') deliveredMarkers.add(sub.marker)
        else failedWakeMarkers.add(sub.marker)
      }
      // Every retained task preserves its immutable original turnId.
      for (const tasks of modelThreads.values()) {
        for (const entry of tasks) assert.equal(entry.task.turnId, entry.turnId)
      }
    }

    // Extra flush after all complete must NOT replay any failed or delivered result.
    const attemptsAfterAll = wakeAttempts.length
    queue.schedule()
    await flushImmediate()
    await flushImmediate()
    assert.equal(wakeAttempts.length, attemptsAfterAll, 'extra flush must never replay failed or completed results')

    // Every turn appears in finishedTurns at most once.
    const seenFinished = new Set()
    for (const row of finishedTurns) {
      assert.equal(seenFinished.has(row.turnId), false, `turn ${row.turnId} finished more than once`)
      seenFinished.add(row.turnId)
    }

    // Any turn that emitted wake_failed must have source === 'companion'.
    for (const ev of reportEvents) {
      if (ev.reason === 'wake_failed') {
        assert.equal(db.prepare('SELECT source FROM turn WHERE id=?').get(ev.turnId).source, 'companion')
      }
    }

    // All surviving results must eventually be cleared with no lingering waiting tasks.
    for (const thId of modelThreads.keys()) {
      assert.equal(queue.thread(thId).length, 0)
    }
    queue.shutdown()
  }
})

test('property: followUps never auto-resends after steer attempt, guards accepted against late steerFailed, and enforces idempotency', t => {
  const rng = createRng(0xF011_0002)
  for (let trial = 0; trial < 30; trial++) {
    const { db, transaction } = makeTempDb(t, `cf-fuprop-${trial}-`)
    const threadId = `th-${trial}`
    let turnId = `turn-${trial}-0`
    seedThread(db, `proj-${trial}`, threadId, turnId, 'codex', 'm1', 'high')

    const sendCounts = new Map()
    const acceptedIds = new Set()
    const consumedIds = new Set()
    const controller = new AbortController()
    const task = {
      threadId, turnId, instanceId: 'codex', model: 'm1', effort: 'high',
      controller, issueIds: new Map(),
      steer: undefined,
    }
    const live = new Map([[turnId, task]])
    const shouldThrow = rng.bool(0.3)
    const steerFn = (id) => {
      sendCounts.set(id, (sendCounts.get(id) ?? 0) + 1)
      if (shouldThrow && rng.bool(0.5)) throw new Error('transport_lost')
    }
    const api = followUps({
      db, transaction, live,
      push: () => {},
      prepareFollowIssue: () => {},
      referencedIssue: () => null,
      spells: null,
    })

    const created = []
    let nextId = 0
    for (let step = 0; step < 35; step++) {
      const op = rng.pick(['enqueue', 'steer', 'ready', 'accepted', 'steered', 'steerFailed', 'editCycle', 'promote', 'duplicate'])
      if (op === 'enqueue') {
        const inputId = `ext-${trial}-${++nextId}`
        const text = `msg ${nextId}`
        const source = rng.pick(['companion', 'workbench'])
        const res = api.enqueueExternal({ threadId, turnId, inputId, text, source })
        assert.equal(res.duplicate, false)
        assert.equal(res.outcome, 'queued')
        created.push({ inputId, text, source })
      } else if (op === 'duplicate' && created.length) {
        const item = rng.pick(created)
        const prior = db.prepare('SELECT state,source,text FROM followUp WHERE id=?').get(item.inputId)
        if (prior) {
          const dup = api.enqueueExternal({ threadId, turnId, inputId: item.inputId, text: prior.text, source: prior.source })
          assert.equal(dup.duplicate, true)
          assert.throws(() => api.enqueueExternal({ threadId, turnId, inputId: item.inputId, text: prior.text + '!', source: prior.source }), err => err.code === 'IDEMPOTENCY_CONFLICT')
          assert.throws(() => api.enqueueExternal({ threadId: 'other-thread', turnId, inputId: item.inputId, text: prior.text, source: prior.source }), err => err.code === 'IDEMPOTENCY_CONFLICT')
          if (prior.source === 'workbench') {
            assert.throws(() => api.enqueueExternal({ threadId, turnId, inputId: item.inputId, text: prior.text, source: 'companion' }), err => err.code === 'IDEMPOTENCY_CONFLICT')
          }
        }
      } else if (op === 'ready') {
        api.ready(task, rng.bool(0.8) ? steerFn : null)
      } else if (op === 'steer') {
        const inputId = `ui-${trial}-${++nextId}`
        const text = `steer ${nextId}`
        const draft = db.prepare('SELECT draft FROM thread WHERE id=?').get(threadId).draft
        if (draft === '' && !api.editing(threadId)) {
          db.prepare('UPDATE thread SET draft=? WHERE id=?').run(text, threadId)
          const res = api.request({ type: 'followUp', mode: 'steer', threadId, turnId, inputId, draft: text, expectedDraft: text })
          res.afterCommit?.()
          created.push({ inputId, text, source: 'workbench' })
        }
      } else if (op === 'promote') {
        const queued = db.prepare("SELECT id FROM followUp WHERE threadId=? AND turnId=? AND state='queued' AND savedDraft IS NULL ORDER BY seq LIMIT 1").get(threadId, turnId)
        if (queued && api.canSteer({ turnId, provider: 'codex', model: 'm1', effort: 'high' })) {
          const res = api.request({ type: 'manageFollowUp', action: 'promote', threadId, turnId, inputId: queued.id })
          res.afterCommit?.()
        }
      } else if (op === 'accepted' && created.length) {
        const item = rng.pick(created)
        const entry = task.steerReceipts?.get(item.inputId)
        api.accepted(task, item.inputId)
        if (entry && entry.pendingText === null && live.get(turnId) === task) acceptedIds.add(item.inputId)
      } else if (op === 'steerFailed' && created.length) {
        const item = rng.pick(created)
        const wasAccepted = acceptedIds.has(item.inputId)
        api.receipt(task, { id: item.inputId, type: 'steerFailed' })
        if (wasAccepted) {
          const row = db.prepare('SELECT state FROM followUp WHERE id=?').get(item.inputId)
          if (row) assert.notEqual(row.state, 'held', 'late steerFailed must never revert an accepted steer to held')
          if (row) assert.notEqual(row.state, 'queued', 'late steerFailed must never re-queue an accepted steer')
        }
      } else if (op === 'steered' && created.length) {
        const item = rng.pick(created)
        const row = api.receipt(task, { id: item.inputId, type: 'steered' })
        if (row) consumedIds.add(row.id)
      } else if (op === 'editCycle') {
        const queued = db.prepare("SELECT id,text,source FROM followUp WHERE threadId=? AND state='queued' ORDER BY seq LIMIT 1").get(threadId)
        if (queued && !api.editing(threadId)) {
          api.request({ type: 'manageFollowUp', action: 'edit', threadId, turnId, inputId: queued.id })
          if (rng.bool(0.5)) {
            api.request({ type: 'manageFollowUp', action: 'discard', threadId, turnId, inputId: queued.id })
            assert.equal(db.prepare('SELECT source FROM followUp WHERE id=?').get(queued.id).source, queued.source)
          } else {
            db.prepare('UPDATE thread SET draft=? WHERE id=?').run(queued.text + ' edited', threadId)
            api.request({ type: 'manageFollowUp', action: 'update', threadId, turnId, inputId: queued.id })
            assert.equal(db.prepare('SELECT source FROM followUp WHERE id=?').get(queued.id).source, 'workbench')
          }
        }
      }
    }

    // Invariant: every inputId is handed to task.steer AT MOST ONCE.
    for (const [id, count] of sendCounts) {
      assert.equal(count, 1, `inputId ${id} was steered ${count} times (must be <= 1)`)
    }

    // Settle on failure: accepted items drain in order; remaining steering become unconfirmed (never queued).
    const recorded = []
    const held = api.settle(task, false, row => { if (row) recorded.push(row.id) })
    const remainingStates = db.prepare('SELECT id,state FROM followUp WHERE threadId=?').all(threadId)
    for (const row of remainingStates) {
      assert.notEqual(row.state, 'steering', 'settle must leave no steering rows')
      assert.notEqual(row.state, 'queued', 'failed settle must leave no queued rows')
    }
    for (const id of acceptedIds) {
      if (!consumedIds.has(id)) assert.ok(recorded.includes(id), `accepted item ${id} must be recorded on settle`)
    }
    assert.ok(held.every(row => row.threadId === threadId))
  }
})

test('property: summary/continuation/monitorPrompt stay deterministic, bounded, valid JSON, and redacted; lastNonEmptyLine matches oracle', () => {
  const rng = createRng(0xA160_0003)
  const secretToken = 'sk-proj-1234567890abcdef1234567890'
  const chars = ['a', 'b', 'c', '\n', '\r\n', '\r', ' ', '\t', ' fish ', '🐟', '\uD83D', '\uDC1F', '中']

  // Exhaustive-ish check of classifyProgressUpdate + lastNonEmptyLine against naive split(/\r?\n/u) oracle.
  for (let i = 0; i < 300; i++) {
    let text = ''
    const len = rng.int(0, 40)
    for (let j = 0; j < len; j++) text += rng.pick(chars)
    const res = classifyProgressUpdate({ kind: 'command', event: {}, output: text, prevOutput: '', prevSignal: '', prevOutputSeq: 0 })
    const expected = oracleLastNonEmptyLine(text)
    assert.equal(res.summary, expected, `mismatch for ${JSON.stringify(text)}`)
    // Idempotence: re-feeding the same output & signal reports progressed === false.
    const repeat = classifyProgressUpdate({ kind: 'command', event: {}, output: text, prevOutput: text, prevSignal: res.signal, prevOutputSeq: res.outputSeq })
    assert.equal(repeat.progressed, false)
    // silentHint always ignored.
    const silent = classifyProgressUpdate({ kind: 'command', event: { silentHint: true, outputSeq: 99, progress: '2m 无新输出' }, output: text + '!', prevOutput: text, prevSignal: res.signal, prevOutputSeq: res.outputSeq })
    assert.equal(silent.progressed, false)
  }

  // continuation & monitorPrompt stability + invariants.
  const monitorLimits = DESKTOP.work.background.monitor
  for (let trial = 0; trial < 80; trial++) {
    const taskCount = rng.int(1, 14)
    const tasks = []
    const monitorItems = []
    const t0 = 1_000_000
    for (let i = 0; i < taskCount; i++) {
      const stalled = rng.bool(0.4)
      const output = (rng.bool(0.5) ? `api_key=${secretToken} ` : '') + 'x'.repeat(rng.int(0, 5000)) + (rng.bool(0.3) ? '\uD83D' : '')
      const agentId = 'agt_' + i.toString(16).padStart(32, '0')
      tasks.push({
        kind: rng.pick(['command', 'subagent', 'background_task']),
        label: `task-${i}-${rng.bool(0.3) ? '🐟' : 'work'}`,
        status: rng.pick(['completed', 'failed']),
        exitCode: rng.bool(0.5) ? 0 : 1,
        output,
        agentId,
        provider: 'codex',
        model: `m-${i}`,
        truncated: rng.bool(0.2),
      })
      monitorItems.push({
        key: `w:${i}:${agentId}`,
        id: `m-${i}`,
        kind: 'subagent',
        label: `label-${i}-${'a'.repeat(rng.int(0, 90))}`,
        awaited: true,
        startedAt: t0,
        lastProgressAt: t0 + (stalled ? 0 : 250_000),
        progressSeq: 0,
        stallNotifiedSeq: stalled ? -1 : 0,
        agentId,
        provider: 'codex',
        model: `m-${i}`,
        lastRealProgress: rng.bool(0.5) ? `Authorization: Bearer ${secretToken} step-${i}` : `step-${i}`,
        output,
      })
    }

    const contLimits = { tailChars: 4096, maxContinuationChars: rng.int(600, 16384) }
    const c1 = continuation(tasks, contLimits)
    const c2 = continuation(tasks, contLimits)
    assert.equal(c1, c2, 'continuation must not drift across recomputation')
    assert.ok(c1.length <= contLimits.maxContinuationChars)
    assert.equal(c1, c1.toWellFormed())

    // Every complete summary line (starts with '{' and ends with '}') parses as valid JSON.
    const cJsonLines = c1.split('\n').filter(line => line.startsWith('{') && line.endsWith('}'))
    for (const line of cJsonLines) {
      const obj = JSON.parse(line)
      if (obj.agentId) {
        const src = tasks.find(tk => tk.agentId === obj.agentId)
        assert.equal(obj.provider, src.provider)
        assert.equal(obj.model, src.model)
        assert.equal(Boolean(obj.truncated), Boolean(src.truncated || src.output.length > contLimits.tailChars))
      }
    }

    const evaluation = evaluateBackgroundMonitor({
      now: t0 + rng.int(180_000, 900_000),
      originAt: t0,
      lastCheckAt: t0,
      reviewCount: 0,
      nextRetryAt: rng.bool(0.3) ? t0 + 999_999 : null,
      items: monitorItems,
    }, monitorLimits)
    assert.equal(Number.isFinite(evaluation.nextDeadlineAt), true)
    if (evaluation.backingOff) assert.equal(evaluation.wakeDue, false)

    const maxPromptChars = rng.int(700, monitorLimits.maxPromptChars)
    const p1 = monitorPrompt({ reasons: evaluation.reasons, elapsedMs: evaluation.elapsedMs, reviewCount: evaluation.dueReviewCount, items: evaluation.items, limits: { ...monitorLimits, maxPromptChars } })
    const p2 = monitorPrompt({ reasons: evaluation.reasons, elapsedMs: evaluation.elapsedMs, reviewCount: evaluation.dueReviewCount, items: evaluation.items, limits: { ...monitorLimits, maxPromptChars } })
    assert.equal(p1, p2, 'monitorPrompt must not drift across recomputation')
    assert.ok(p1.length <= maxPromptChars)
    assert.equal(p1.includes(secretToken), false, 'monitorPrompt must redact secrets')
    assert.equal(p1, p1.toWellFormed())
    const pJsonLines = p1.split('\n').filter(line => line.startsWith('{'))
    for (const line of pJsonLines) JSON.parse(line)
    const lastObj = pJsonLines.length ? JSON.parse(pJsonLines.at(-1)) : null
    if (lastObj && 'omittedTasks' in lastObj) {
      assert.equal(lastObj.omittedTasks, taskCount - (pJsonLines.length - 1))
      const includedIds = new Set(pJsonLines.slice(0, -1).map(l => JSON.parse(l).agentId))
      const expectedOmittedStalled = evaluation.items.filter(it => !includedIds.has(it.agentId) && it.stalled).length
      assert.equal(lastObj.omittedStalled, expectedOmittedStalled)
    }

    // Retry delay monotonicity & cap.
    let prevDelay = 0
    for (let f = 0; f <= 8; f++) {
      const delay = monitorRetryDelayMs(f, monitorLimits)
      assert.ok(delay >= prevDelay && delay <= monitorLimits.maxRetryBackoffMs)
      prevDelay = delay
    }
  }
})

test('property: agent-threads isolates cross-CLI ownership, preserves non-empty metadata, and avatar selection matches oracle', async t => {
  const rng = createRng(0xA6E7_0004)
  const { db } = makeTempDb(t, 'cf-atprop-')
  installHistoryViews(db)
  seedThread(db, 'p1', 'thA', 'tuA', 'codex')
  seedThread(db, 'p1', 'thB', 'tuB', 'codex')
  const insertMsg = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const recA = recordAgents(db, insertMsg, 'thA', 'tuA')
  const recB = recordAgents(db, insertMsg, 'thB', 'tuB')

  const model = new Map()
  for (let i = 0; i < 60; i++) {
    const owner = rng.pick(['A', 'B'])
    const rec = owner === 'A' ? recA : recB
    const agentId = rng.pick(['agt_' + '1'.repeat(32), 'agt_' + '2'.repeat(32)])
    const instanceId = rng.pick(['', 'codex', 'agy'])
    const modelName = rng.pick(['', 'gpt-5', 'gemini-2.5'])
    const hasNative = rng.bool(0.5)
    const clearNative = hasNative && rng.bool(0.2)
    const nativeSessionId = rng.pick(['', `ns-${owner}-${i}`])
    const event = {
      agentId,
      instanceId,
      model: modelName,
      name: rng.pick(['', 'helper']),
      status: rng.pick(['running', 'completed']),
      ...(clearNative ? { clearNativeSession: true } : hasNative ? { nativeSessionId } : {}),
      message: { id: `m-${i}`, role: 'assistant', text: `${owner}:${agentId}:${i}` },
    }
    const res = rec(event, () => {})
    const key = `${owner}:${agentId}`
    const prev = model.get(key) ?? { id: res.id, instanceId: '', model: '', nativeSessionId: null, messages: [] }
    const next = {
      id: prev.id,
      instanceId: instanceId || prev.instanceId,
      model: modelName || prev.model,
      nativeSessionId: clearNative ? null : (hasNative && nativeSessionId ? nativeSessionId : prev.nativeSessionId),
      messages: [...prev.messages, `${owner}:${agentId}:${i}`],
    }
    model.set(key, next)
    const row = db.prepare('SELECT instanceId,model,nativeSessionId FROM agentThread WHERE messageId=?').get(res.id)
    assert.equal(row.instanceId, next.instanceId)
    assert.equal(row.model, next.model)
    assert.equal(row.nativeSessionId, next.nativeSessionId)
  }

  let runnerCalled = 0
  const reader = agentReader(db, { agentThreads: async () => { runnerCalled++; return [] } }, () => true)
  for (const [key, entry] of model) {
    const [owner, agentId] = key.split(':')
    const threadId = owner === 'A' ? 'thA' : 'thB'
    const otherThreadId = owner === 'A' ? 'thB' : 'thA'
    if (entry.instanceId) {
      const read = await reader({ threadId, messageId: entry.id, requestId: randomUUID() })
      assert.equal(read.ok, true)
      for (const m of read.agents[0].messages) {
        assert.ok(m.text.startsWith(`${owner}:${agentId}:`), `cross-CLI read leaked ${m.text}`)
      }
      const wrongOwner = await reader({ threadId: otherThreadId, messageId: entry.id, requestId: randomUUID() })
      assert.equal(wrongOwner.ok, false)
    }
  }
  assert.equal(runnerCalled, 0, 'cross-CLI reads must never call runner.agentThreads')

  // Avatar selection oracle check.
  const candidates = [...AGENT_AVATAR_IDS, 'legacy', '', null, 42, '__proto__']
  for (let i = 0; i < 150; i++) {
    const len = rng.int(0, 40)
    const recent = Array.from({ length: len }, () => rng.pick(candidates))
    const sample = rng.pick([0, 0.25, 0.5, 0.999, 1, -1, NaN])
    const picked = pickNextAgentAvatar(recent, { random: () => sample })
    assert.equal(isFixedAgentAvatarId(picked), true)
    assert.equal(isValidAgentAvatarId(picked), true)
    const expected = oraclePickNextAvatar(recent, AGENT_AVATAR_IDS)
    if (expected.kind === 'unused') assert.ok(expected.unused.includes(picked))
    else assert.equal(picked, expected.expected)
  }

  // Routing & companion-report pure invariants.
  const ctx = {
    now: () => 't0',
    resolveProvider: id => id === 'codex' || id === 'agy' ? id : '',
    driverOf: id => id,
    models: () => [{ id: 'm1' }],
    isEffort: e => e === 'high',
  }
  for (let i = 0; i < 60; i++) {
    const providerId = rng.pick(['', 'codex', 'agy', 'gone'])
    const modelId = rng.pick(['', 'm1', 'unknown'])
    const effort = rng.pick(['', 'high', 'bad'])
    const avatarId = rng.pick(['', 'whale', 'invalid'])
    const role = normalizeAgentRole({ id: 'r1', title: 'R', whenToUse: 'w', providerId, model: modelId, effort, avatarId }, ctx)
    if (providerId === 'gone' || avatarId === 'invalid') assert.equal(role, null)
    else {
      assert.ok(role)
      if (providerId !== 'codex' || modelId !== 'm1' || effort !== 'high') assert.equal(role.effort, '')
      assert.equal(role.avatarId, avatarId)
    }
    const sources = Array.from({ length: rng.int(0, 4) }, () => ({ source: rng.pick(['companion', 'workbench', 'unknown']) }))
    const expectedSource = sources.length > 0 && sources.every(s => s.source === 'companion') ? 'companion' : 'workbench'
    assert.equal(deriveBackgroundWakeSource(sources), expectedSource)
  }

  const secret = 'test-secret'
  const frame = buildReportEventFrame({
    reportRef: deriveOpaqueReportKey(secret, 'rr', 'r1'),
    sessionKey: deriveOpaqueReportKey(secret, 'sk', 's1'),
    turnKey: deriveOpaqueReportKey(secret, 'tk', 't1'),
    itemKey: deriveOpaqueReportKey(secret, 'ik', 'i1'),
    eventKind: 'completed',
    version: 1,
  })
  assert.ok(frame)
  assert.equal(validateReportReadEnvelope({ type: 'companionReportRead', requestId: 'req-1', reportRef: frame.reportRef }).ok, true)
  assert.equal(validateReportReadEnvelope({ type: 'companionReportRead', requestId: 'req-1', reportRef: frame.reportRef, extra: 1 }).ok, false)
})
