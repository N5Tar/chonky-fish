import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { isAgyModelWarning } from '../../algorithms/agy-outcome.ts'
import {
  completionForSession,
  normalizeRoleName,
  parseAgyTranscriptLine,
  promptDigest,
  resolveSubagentBindings,
} from '../../algorithms/agy-subagents.ts'
import { agyAgents } from '../agy-agents.ts'
import { readAgyAgentHistory } from '../agy-history.ts'
import { agyText } from '../agy-text.ts'
import { createAgyTranscriptTailer, readAgyTranscriptEntries } from '../agy-transcript.ts'
import { agy } from '../agy.ts'

const workLimits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents
const sha256 = value => createHash('sha256').update(value).digest('hex')

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, items) => items[Math.floor(rng() * items.length)]
const shuffle = (rng, items) => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
const uuid = (prefix, n) => `${prefix.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

function truncatedSpec(promptText, prefixBytes, corruptTotal = 0, corruptPrefix = false) {
  const serialized = Buffer.from(JSON.stringify(promptText), 'utf8')
  const len = Math.min(serialized.length, prefixBytes)
  const slice = serialized.subarray(0, len)
  const digest = sha256(corruptPrefix ? Buffer.concat([slice.subarray(0, -1), Buffer.from([slice[slice.length - 1] ^ 1])]) : slice)
  return {
    prefixDigest: digest,
    prefixBytes: len,
    totalBytes: serialized.length + corruptTotal,
  }
}

test('property: resolveSubagentBindings enforces bijection, isolation, truncation exactness, and historical conservatism', () => {
  const rng = makeRng(0xac910001)
  const roles = ['Reviewer', 'Coder', 'Tester', 'Research']
  const tools = ['invoke_subagent', 'start_subagent', 'swarm']

  for (let trial = 0; trial < 300; trial++) {
    const parent = uuid(0x1000 + trial, 0)
    const idPool = Array.from({ length: 10 }, (_, i) => uuid(0x2000 + trial, i + 1))
    const conflicted = new Set(idPool.filter(() => rng() < 0.2))
    const allowOrderPairing = rng() < 0.5
    const allowStandaloneSingle = rng() < 0.5

    const cardCount = randInt(rng, 1, 8)
    const cards = []
    const prompts = []
    for (let i = 0; i < cardCount; i++) {
      const role = normalizeRoleName(pick(rng, roles), workLimits)
      const isLong = rng() < 0.35
      const base = isLong ? `Long task ${i}: ` + 'x'.repeat(2300 + randInt(rng, 0, 500)) : `Task ${rng() < 0.3 ? 'shared' : i}`
      const digest = promptDigest(base, workLimits)
      const boundId = rng() < 0.2 ? pick(rng, [parent, ...idPool]) : ''
      const card = {
        cardKey: `card-${i}`,
        sessionId: boundId,
        failed: rng() < 0.2,
        toolCallId: rng() < 0.35 ? `tc-${randInt(rng, 0, 4)}` : '',
        toolName: rng() < 0.8 ? pick(rng, tools) : '',
        name: role,
        promptDigest: rng() < 0.9 ? digest : '',
        promptText: base,
        promptSummary: null,
        hasPrompt: rng() < 0.9,
        status: rng() < 0.5 ? 'completed' : 'running',
      }
      if (!card.promptDigest) card.hasPrompt = false
      cards.push(card)
      prompts.push(base)
    }

    const batchCount = randInt(rng, 0, 4)
    const batches = []
    let lineIndex = 0
    for (let b = 0; b < batchCount; b++) {
      const k = randInt(rng, 0, 5)
      const calls = []
      for (let c = 0; c < k; c++) {
        const srcCard = pick(rng, cards)
        const srcPrompt = prompts[cards.indexOf(srcCard)]
        const useTrunc = rng() < 0.35 && Buffer.byteLength(JSON.stringify(srcPrompt), 'utf8') > 2048
        const trunc = useTrunc ? truncatedSpec(srcPrompt, 2048, rng() < 0.25 ? 1 : 0, rng() < 0.2) : null
        const callDigest = trunc ? `trunc:${trunc.totalBytes}:${trunc.prefixBytes}:${trunc.prefixDigest}` : (rng() < 0.85 ? srcCard.promptDigest : promptDigest('other-' + c, workLimits))
        calls.push({
          index: c,
          toolCallId: rng() < 0.2 ? srcCard.toolCallId : '',
          toolName: srcCard.toolName || pick(rng, tools),
          name: rng() < 0.9 ? srcCard.name : pick(rng, roles),
          promptDigest: callDigest,
          truncatedPrompt: trunc,
          hasPrompt: !!callDigest,
          key: JSON.stringify([srcCard.toolName, srcCard.name, callDigest]),
        })
      }
      const m = randInt(rng, 0, 5)
      const created = Array.from({ length: m }, (_, idx) => {
        const rawId = rng() < 0.08 ? parent : pick(rng, idPool)
        const sessionId = rng() < 0.15 ? rawId.toUpperCase() : rawId
        const explicitCard = rng() < 0.2 ? pick(rng, cards) : null
        return {
          kind: 'created',
          lineIndex: ++lineIndex,
          timestampMs: 1000 + lineIndex,
          sessionId,
          toolCallId: explicitCard && rng() < 0.5 ? explicitCard.toolCallId : '',
          role: explicitCard ? explicitCard.name : '',
          promptDigest: explicitCard && rng() < 0.7 ? explicitCard.promptDigest : '',
        }
      })
      batches.push({ id: b + 1, lineIndex: ++lineIndex, calls, created })
    }

    const standaloneCreated = Array.from({ length: randInt(rng, 0, 3) }, () => ({
      kind: 'created',
      lineIndex: ++lineIndex,
      timestampMs: 1000 + lineIndex,
      sessionId: pick(rng, idPool),
      toolCallId: rng() < 0.25 ? `tc-${randInt(rng, 0, 3)}` : '',
      role: rng() < 0.25 ? pick(rng, roles) : '',
      promptDigest: rng() < 0.25 ? pick(rng, cards).promptDigest : '',
    }))

    const listStates = new Map()
    for (const id of idPool) {
      if (rng() < 0.5) {
        listStates.set(id, {
          sessionId: id,
          role: rng() < 0.8 ? pick(rng, roles) : '',
          state: pick(rng, ['running', 'idle', 'failed', 'cancelled']),
          lastStepTimeMs: null,
          lineIndex: ++lineIndex,
        })
      }
    }

    const input = { cards, batches, standaloneCreated, listStates, parentSessionId: parent, conflictedSessions: conflicted, allowOrderPairing, allowStandaloneSingle }
    const bindings = resolveSubagentBindings(input)

    // Independent oracle checks.
    const cardByKey = new Map(cards.map(c => [c.cardKey, c]))
    const prebound = new Set(cards.map(c => c.sessionId.toLowerCase()).filter(Boolean))
    const seenCards = new Set()
    const seenSessions = new Set()
    const batchById = new Map(batches.map(b => [b.id, b]))

    for (const binding of bindings) {
      const card = cardByKey.get(binding.cardKey)
      assert.ok(card, `trial ${trial}: bound unknown card`)
      assert.equal(card.failed, false, `trial ${trial}: failed card bound`)
      assert.equal(card.sessionId, '', `trial ${trial}: already-bound card rebound`)
      assert.equal(seenCards.has(binding.cardKey), false, `trial ${trial}: duplicate card binding`)
      assert.equal(seenSessions.has(binding.sessionId), false, `trial ${trial}: duplicate session binding`)
      assert.notEqual(binding.sessionId, parent, `trial ${trial}: parent self-bound`)
      assert.equal(conflicted.has(binding.sessionId), false, `trial ${trial}: conflicted session bound`)
      assert.equal(prebound.has(binding.sessionId), false, `trial ${trial}: prebound session stolen`)
      seenCards.add(binding.cardKey)
      seenSessions.add(binding.sessionId)

      if (!allowOrderPairing) assert.notEqual(binding.source, 'batch_order')
      if (!allowStandaloneSingle) assert.notEqual(binding.source, 'standalone_single')

      if (binding.batchId !== null) {
        const batch = batchById.get(binding.batchId)
        assert.ok(batch)
        assert.ok(batch.created.some(entry => entry.sessionId === binding.sessionId), `trial ${trial}: session not literally in batch.created`)
      }
      if (!['explicit_tool_call', 'explicit_identity'].includes(binding.source)) {
        const listInfo = listStates.get(binding.sessionId)
        if (listInfo?.role) {
          assert.equal(listInfo.role, card.name, `trial ${trial}: list role contradiction on ${binding.source}`)
        }
      }
    }

    // Historical-mode truncated-prompt oracle: if a batch only has truncated calls and binds via anchor/list/single_batch,
    // verify the matched card's raw JSON byte length and prefix digest match an actual call in that batch.
    if (!allowOrderPairing && !allowStandaloneSingle) {
      for (const binding of bindings) {
        if (!['anchor', 'list', 'single_batch'].includes(binding.source)) continue
        const card = cardByKey.get(binding.cardKey)
        const batch = batchById.get(binding.batchId)
        const buf = Buffer.from(JSON.stringify(card.promptText), 'utf8')
        const matchesAnyCall = batch.calls.some(call => {
          if (call.name !== card.name || !call.hasPrompt) return false
          if (!call.truncatedPrompt) return call.promptDigest === card.promptDigest
          return buf.length === call.truncatedPrompt.totalBytes &&
            buf.length >= call.truncatedPrompt.prefixBytes &&
            sha256(buf.subarray(0, call.truncatedPrompt.prefixBytes)) === call.truncatedPrompt.prefixDigest
        })
        assert.equal(matchesAnyCall, true, `trial ${trial}: ${binding.source} binding failed independent prompt oracle`)
      }
    }
  }
})

test('property: completionForSession matches independent oracle and guarantees at-most-once delivery per entryKey', () => {
  const rng = makeRng(0xac910002)
  const sessions = [uuid(0x3000, 1), uuid(0x3000, 2), uuid(0x3000, 3)]
  const outcomes = ['completed', 'failed', 'cancelled', 'non_terminal']
  const listPool = ['running', 'working', 'blocked', 'waiting', 'idle', 'completed', 'failed', 'error', 'cancelled', 'aborted']

  for (let trial = 0; trial < 300; trial++) {
    const createdLine = randInt(rng, -1, 10)
    const completions = Array.from({ length: randInt(rng, 0, 20) }, (_, i) => {
      const sessionId = pick(rng, sessions)
      const lineIndex = randInt(rng, 0, 25)
      return {
        kind: 'completion',
        sessionId,
        lineIndex,
        outcome: pick(rng, outcomes),
        timestampMs: 1000 + i,
        entryKey: `${lineIndex}:${sessionId}:${i}`,
      }
    })
    const listStates = new Map()
    for (const s of sessions) {
      if (rng() < 0.7) {
        listStates.set(s, { sessionId: s, role: 'R', state: pick(rng, listPool), lastStepTimeMs: null, lineIndex: randInt(rng, 0, 30) })
      }
    }
    const target = pick(rng, sessions)
    const consumed = new Set()
    const delivered = []

    for (let step = 0; step < completions.length + 2; step++) {
      // Independent oracle.
      let oracleLatest = null
      for (const item of completions) {
        if (item.sessionId === target && item.lineIndex > createdLine && !consumed.has(item.entryKey)) {
          oracleLatest = item
        }
      }
      let expected = null
      if (oracleLatest) {
        const info = listStates.get(target)
        const state = info && info.lineIndex >= oracleLatest.lineIndex ? info.state : ''
        if (['running', 'working', 'blocked', 'waiting'].includes(state)) expected = null
        else if (['failed', 'error'].includes(state)) expected = 'failed'
        else if (['cancelled', 'aborted'].includes(state)) expected = 'cancelled'
        else if (oracleLatest.outcome === 'non_terminal') expected = null
        else expected = oracleLatest.outcome
      }

      const actual = completionForSession(target, createdLine, completions, listStates, consumed)
      assert.equal(actual?.outcome ?? null, expected, `trial ${trial} step ${step}: outcome mismatch`)
      if (!actual) break
      assert.equal(consumed.has(actual.entryKey), false, `trial ${trial}: duplicate entryKey delivered`)
      assert.ok(actual.lineIndex > createdLine)
      consumed.add(actual.entryKey)
      delivered.push(actual.entryKey)
    }
    assert.equal(new Set(delivered).size, delivered.length)
  }
})

test('property: agyAgents never binds parent, never leaks thoughts, revokes conflicts, and never reopens terminal cards', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cf-acp-prop-agents-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rng = makeRng(0xac910003)

  for (let trial = 0; trial < 80; trial++) {
    const parent = uuid(0x4000 + trial, 0)
    const childPool = [uuid(0x4000 + trial, 1), uuid(0x4000 + trial, 2), uuid(0x4000 + trial, 3)]
    const logsDir = join(dir, 'brain', parent, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    const transcript = join(logsDir, 'transcript.jsonl')
    writeFileSync(transcript, '')

    const events = []
    const agents = agyAgents({
      identity: { sessionId: parent },
      options: { provider: 'agy', cwd: '/project', runtime: { env: { ANTIGRAVITY_DATA_DIR: dir } } },
      emit: event => events.push(event),
    })

    const cards = []
    const transcriptLines = []
    const callSpecs = [
      { id: 'c0', role: 'Alpha', prompt: `Task Alpha ${trial}` },
      { id: 'c1', role: 'Beta', prompt: `Task Beta ${trial}` },
    ]
    if (rng() < 0.7) {
      transcriptLines.push({
        type: 'PLANNER_RESPONSE',
        tool_calls: callSpecs.map(s => ({ name: 'invoke_subagent', args: { Role: s.role, Prompt: s.prompt } })),
      })
    }
    const createdOrder = shuffle(rng, childPool.slice(0, 2))
    const appendTranscript = row => appendFileSync(transcript, JSON.stringify(row) + '\n')
    for (const row of transcriptLines) appendTranscript(row)

    const toolById = new Map()
    const terminalCards = new Set()
    const cardState = new Map()
    const trackEventsFrom = start => {
      for (let i = start; i < events.length; i++) {
        const e = events[i]
        assert.notEqual(e.nativeSessionId, parent, `trial ${trial}: parent leaked as nativeSessionId`)
        if (e.message?.role === 'assistant') {
          assert.equal(e.message.text.includes('SECRET_THOUGHT'), false, `trial ${trial}: thought leaked into child message`)
        }
        const prev = cardState.get(e.agentId) ?? { session: '', status: '' }
        const nextSession = e.clearNativeSession ? '' : (e.nativeSessionId || prev.session)
        const nextStatus = e.status || prev.status
        if (terminalCards.has(e.agentId)) {
          assert.notEqual(nextStatus, 'running', `trial ${trial}: terminal card reopened to running`)
        }
        if (nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled') {
          terminalCards.add(e.agentId)
        }
        cardState.set(e.agentId, { session: nextSession, status: nextStatus })
      }
      // Invariant: distinct non-reused active cards must never share the same nativeSessionId.
      const activeOwners = new Map()
      for (const [agentId, st] of cardState) {
        if (!st.session || st.status !== 'running') continue
        assert.equal(activeOwners.has(st.session), false, `trial ${trial}: session ${st.session} bound to both ${activeOwners.get(st.session)} and ${agentId}`)
        activeOwners.set(st.session, agentId)
      }
    }

    const actions = shuffle(rng, [
      () => {
        const spec = callSpecs[0]
        const tool = toolById.get(spec.id) ?? { name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent' }
        toolById.set(spec.id, tool)
        cards.push(spec.id)
        const rawOutput = rng() < 0.35 ? { conversationId: rng() < 0.2 ? parent : pick(rng, childPool) } : undefined
        const before = events.length
        agents.observe(tool, { sessionUpdate: 'tool_call', toolCallId: spec.id, name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', rawInput: { Role: spec.role, Prompt: spec.prompt }, ...(rawOutput && { rawOutput }) }, rng() < 0.5 ? 'running' : 'completed')
        trackEventsFrom(before)
      },
      () => {
        const spec = callSpecs[1]
        const tool = toolById.get(spec.id) ?? { name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent' }
        toolById.set(spec.id, tool)
        cards.push(spec.id)
        const status = rng() < 0.25 ? 'failed' : rng() < 0.5 ? 'running' : 'completed'
        const before = events.length
        agents.observe(tool, { sessionUpdate: 'tool_call', toolCallId: spec.id, name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', rawInput: { Role: spec.role, Prompt: spec.prompt } }, status)
        trackEventsFrom(before)
      },
      () => {
        for (const id of createdOrder) {
          appendTranscript({ type: 'GENERIC', content: `Created the following subagent:\n${JSON.stringify({ conversationId: id })}` })
          if (rng() < 0.4) appendTranscript({ type: 'GENERIC', content: `Created the following subagent:\n${JSON.stringify({ conversationId: id })}` })
        }
        const before = events.length
        agents.sync()
        trackEventsFrom(before)
      },
      () => {
        const id = pick(rng, [parent, ...childPool])
        const before = events.length
        agents.receive(id, { sessionUpdate: 'agent_thought_chunk', messageId: 'th', content: { type: 'text', text: 'SECRET_THOUGHT' } })
        agents.receive(id, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'visible' } })
        trackEventsFrom(before)
      },
      () => {
        for (const id of childPool.slice(0, 2)) {
          if (rng() < 0.6) appendTranscript({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: `[Message] timestamp=2026-12-28T09:00:00Z sender=${id} content=Done` })
        }
        const before = events.length
        agents.sync()
        trackEventsFrom(before)
      },
    ])

    for (const act of actions) act()
    // Late launch ACKs must never reopen cards already completed or failed.
    for (const [id, tool] of toolById) {
      const before = events.length
      agents.observe(tool, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }, 'completed')
      trackEventsFrom(before)
    }
    const beforeClose = events.length
    agents.close('completed')
    trackEventsFrom(beforeClose)
    assert.equal(agents.owns(parent), false)
    for (const st of cardState.values()) assert.notEqual(st.status, 'running', `trial ${trial}: running card left after close()`)
  }
})

test('property: agyText separates streams, tracks segment IDs, bounds detail, and matches exact model warnings', () => {
  const rng = makeRng(0xac910004)
  const maxStep = workLimits.maxStepChars

  for (let trial = 0; trial < 150; trial++) {
    const events = []
    const stream = agyText({
      options: { provider: 'agy', text: 'user prompt' },
      next: async () => null,
      emit: event => events.push(event),
    })

    let oracleSeq = 0
    let oracleOpen = null
    let expectedDeltas = []
    const steps = randInt(rng, 5, 35)
    for (let s = 0; s < steps; s++) {
      if (rng() < 0.2) {
        stream.close()
        oracleOpen = null
        continue
      }
      const reasoning = rng() < 0.5
      const chunk = rng() < 0.6
      const messageId = rng() < 0.5 ? pick(rng, ['id-a', 'id-b', 'id-c']) : undefined
      const payload = rng() < 0.15 ? '' : (rng() < 0.08 ? 'z'.repeat(maxStep + 500) : `seg-${s}`)
      const sessionUpdate = reasoning
        ? (chunk ? 'agent_thought_chunk' : 'agent_thought')
        : (chunk ? 'agent_message_chunk' : 'agent_message')
      const content = chunk ? { type: 'text', text: payload } : [{ type: 'text', text: payload }, { type: 'image', data: 'IGNORED' }]
      const before = events.length
      stream.receive({ sessionUpdate, messageId, content })

      if (payload) {
        if (oracleOpen && (oracleOpen.reasoning !== reasoning || (messageId && oracleOpen.source && oracleOpen.source !== messageId))) {
          oracleOpen = null
        }
        if (!oracleOpen) oracleOpen = { reasoning, source: messageId ?? null, id: ++oracleSeq }
        oracleOpen.source ??= messageId ?? null
        if (!reasoning) {
          expectedDeltas.push({ type: 'delta', id: oracleOpen.id, text: payload, ...(!chunk && { replace: true }) })
        }
      }
      for (const e of events.slice(before)) {
        if (e.type === 'step') {
          assert.equal(e.kind, 'reasoning')
          assert.ok(e.detail.length <= 2 * maxStep)
          assert.equal(e.detail.includes('IGNORED'), false)
        }
      }
    }
    stream.close()
    assert.deepEqual(events.filter(e => e.type === 'delta'), expectedDeltas, `trial ${trial}: delta stream mismatch`)
    assert.equal(events.filter(e => e.type === 'step').every(e => e.kind === 'reasoning'), true)
  }

  for (const suffix of ['M1', 'A9_B2', 'TEST_123']) {
    const warn = `⚠️ failed to construct executor: unknown model key MODEL_PLACEHOLDER_${suffix}: model not found`
    assert.equal(isAgyModelWarning(warn), true)
    assert.equal(isAgyModelWarning(`  ${warn.replace('️', '')}  `), true)
    assert.equal(isAgyModelWarning(`Quote: ${warn}`), false)
    assert.equal(isAgyModelWarning(`${warn}\nmore`), false)
    assert.equal(isAgyModelWarning(warn.toLowerCase()), false)
  }
})

test('property: agy preserves steering receipts & reply order on out-of-order responses and never confirms on disconnect', async () => {
  const rng = makeRng(0xac910005)
  for (let trial = 0; trial < 120; trial++) {
    const events = []
    let nextId = 0
    const inbox = []
    const waiters = []
    const pushFrame = msg => {
      if (waiters.length) waiters.shift().resolve(msg)
      else inbox.push({ ok: true, msg })
    }
    const pushDisconnect = () => {
      const err = new Error('EOF')
      if (waiters.length) waiters.shift().reject(err)
      else inbox.push({ ok: false, err })
    }
    let steerFn = null
    const promptReqIds = []
    const expectedText = []
    const submitted = []
    const settledOutcome = new Map()
    let disconnected = false

    const rpc = {
      identity: {},
      options: {
        provider: 'agy',
        cwd: '/project',
        text: 'root',
        onSteerReady: fn => { steerFn = fn },
      },
      setup: async method => method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {}, agentInfo: { version: '1.5.9' } }
        : { sessionId: 'sid' },
      session: sessionId => { rpc.identity = { sessionId } },
      start: () => { const id = ++nextId; promptReqIds.push(id); return id },
      send: () => { const id = ++nextId; promptReqIds.push(id); return id },
      notify() {},
      next: async () => {
        if (inbox.length) {
          const item = inbox.shift()
          if (item.ok) return item.msg
          throw item.err
        }
        return await new Promise((resolve, reject) => waiters.push({ resolve, reject }))
      },
      emit: e => events.push(e),
      handle() {},
      unsupported() {},
    }

    const done = agy(rpc)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(typeof steerFn, 'function')

    const ops = randInt(rng, 4, 16)
    const pendingReqs = new Set(promptReqIds)
    const reqToSteer = new Map()

    for (let i = 0; i < ops; i++) {
      const r = rng()
      if (r < 0.3 && submitted.length < 5) {
        const sid = `st-${submitted.length}`
        steerFn(sid, sid)
        const reqId = promptReqIds.at(-1)
        pendingReqs.add(reqId)
        reqToSteer.set(reqId, sid)
        submitted.push(sid)
      } else if (r < 0.65) {
        const chunk = `t${i}-`
        expectedText.push(chunk)
        pushFrame({ method: 'session/update', params: { sessionId: 'sid', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } } })
      } else if (r < 0.8) {
        pushFrame({ method: 'session/update', params: { sessionId: 'sid', update: { sessionUpdate: 'usage_update' } } })
      } else if (pendingReqs.size > 1) {
        const steerReqs = [...pendingReqs].filter(id => reqToSteer.has(id))
        const target = pick(rng, steerReqs)
        pendingReqs.delete(target)
        const sid = reqToSteer.get(target)
        const mode = pick(rng, ['accept', 'refusal', 'error'])
        settledOutcome.set(sid, mode)
        if (mode === 'accept') pushFrame({ id: target, result: { stopReason: 'end_turn' } })
        else if (mode === 'refusal') pushFrame({ id: target, result: { stopReason: 'refusal' } })
        else pushFrame({ id: target, error: { code: -32600, message: 'rejected' } })
      }
      await new Promise(resolve => setImmediate(resolve))
    }

    if (rng() < 0.35 && pendingReqs.size > 0) {
      disconnected = true
      pushDisconnect()
    } else {
      for (const reqId of shuffle(rng, [...pendingReqs])) {
        const sid = reqToSteer.get(reqId)
        if (sid) {
          const mode = pick(rng, ['accept', 'refusal', 'error'])
          settledOutcome.set(sid, mode)
          if (mode === 'accept') pushFrame({ id: reqId, result: { stopReason: 'end_turn' } })
          else if (mode === 'refusal') pushFrame({ id: reqId, result: { stopReason: 'refusal' } })
          else pushFrame({ id: reqId, error: { code: -32600, message: 'rejected' } })
        } else {
          pushFrame({ id: reqId, result: { stopReason: 'end_turn' } })
        }
      }
    }

    let result
    if (disconnected) {
      await assert.rejects(done, /EOF/)
    } else {
      result = await done
      assert.ok(['completed', 'failed', 'cancelled'].includes(result.status))
    }

    // Invariants: text preserved identically; receipts exact; unanswered never confirmed.
    assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), expectedText.join(''), `trial ${trial}: delta concatenation mismatch`)
    const accepted = events.filter(e => e.type === 'steerAccepted').map(e => e.id)
    const failed = events.filter(e => e.type === 'steerFailed').map(e => e.id)
    const steered = events.filter(e => e.type === 'steered').map(e => e.id)

    for (const sid of submitted) {
      const outcome = settledOutcome.get(sid)
      assert.equal(accepted.includes(sid), outcome === 'accept', `trial ${trial}: steerAccepted mismatch for ${sid}`)
      assert.equal(failed.includes(sid), outcome === 'refusal' || outcome === 'error', `trial ${trial}: steerFailed mismatch for ${sid}`)
      if (outcome !== 'accept') assert.equal(steered.includes(sid), false, `trial ${trial}: unconfirmed steer ${sid} was emitted as steered`)
      if (outcome === 'accept') assert.equal(steered.includes(sid), true, `trial ${trial}: accepted steer ${sid} missing from display`)
    }
    assert.equal(new Set(accepted).size, accepted.length)
    assert.equal(new Set(failed).size, failed.length)
    assert.equal(new Set(steered).size, steered.length)
    for (const sid of steered) {
      assert.ok(events.findIndex(e => e.type === 'steerAccepted' && e.id === sid) < events.findIndex(e => e.type === 'steered' && e.id === sid))
    }
    if (disconnected) {
      for (const sid of submitted) {
        if (!settledOutcome.has(sid)) {
          assert.equal(accepted.includes(sid), false)
          assert.equal(steered.includes(sid), false)
        }
      }
    }
  }
})

test('property: agy permission never approves wrong-session, terminal, malformed, unsafe, duplicate-label, or unlisted choices', async () => {
  const rng = makeRng(0xac910006)
  for (let trial = 0; trial < 150; trial++) {
    let approvedCalls = 0
    const handled = []
    const mode = pick(rng, ['wrongSession', 'duplicateOptionId', 'badKind', 'terminalCall', 'bidiDetail', 'duplicateLabels', 'unlistedChoice', 'valid'])
    const options = mode === 'duplicateOptionId'
      ? [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'a', kind: 'reject_once' }]
      : mode === 'badKind'
        ? [{ optionId: 'a', kind: 'allow_forever' }]
        : mode === 'duplicateLabels'
          ? [{ optionId: 'a', kind: 'allow_once', name: 'X' }, { optionId: 'b', kind: 'allow_once', name: 'X' }]
          : [{ optionId: 'yes', kind: 'allow_once', name: 'Once' }, { optionId: 'no', kind: 'reject_once', name: 'No' }]
    const detailText = mode === 'bidiDetail' ? 'safe\u202eunsafe' : 'Run check'
    const queue = [
      {
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: mode === 'wrongSession' ? 'other' : 'sid',
          toolCall: {
            toolCallId: 'tc-1',
            kind: 'execute',
            title: detailText,
            ...(mode === 'terminalCall' && { status: 'completed' }),
          },
          options,
        },
      },
      { id: 1, result: { stopReason: 'end_turn' } },
    ]
    const rpc = {
      identity: {},
      options: {
        provider: 'agy',
        cwd: '/project',
        text: 'check',
        approve: () => { approvedCalls++; return mode === 'unlistedChoice' ? 'injected' : 'yes' },
      },
      setup: async method => method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId: 'sid' },
      session: sessionId => { rpc.identity = { sessionId } },
      start: () => 1,
      next: async () => queue.shift(),
      emit() {},
      handle: (_msg, _denied, action) => { handled.push(Promise.resolve().then(action)) },
      unsupported() {},
    }
    await agy(rpc)
    const [res] = await Promise.all(handled)
    if (mode === 'valid') {
      assert.equal(approvedCalls, 1)
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'yes' } })
    } else if (mode === 'unlistedChoice') {
      assert.equal(approvedCalls, 1)
      assert.deepEqual(res, { outcome: { outcome: 'cancelled' } })
    } else {
      assert.equal(approvedCalls, 0, `mode ${mode} must never call approve`)
      assert.deepEqual(res, { outcome: { outcome: 'cancelled' } })
    }
  }
})

test('property: readAgyAgentHistory enforces cwd/session isolation, thought stripping, in-place tool updates, and tail truncation', async () => {
  const rng = makeRng(0xac910007)
  const childId = uuid(0x5000, 1)
  const cwd = process.cwd()

  for (let trial = 0; trial < 100; trial++) {
    const mismatchCwd = rng() < 0.2
    const frames = []
    const toolIds = ['t1', 't2', 't3']
    const expectedTools = new Map()
    const count = randInt(rng, 1, 100)
    for (let i = 0; i < count; i++) {
      const r = rng()
      if (r < 0.15) {
        frames.push({ method: 'session/update', params: { sessionId: 'foreign', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOREIGN_LEAK' } } } })
      } else if (r < 0.3) {
        frames.push({ method: 'session/update', params: { sessionId: childId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT_LEAK' } } } })
      } else if (r < 0.65) {
        const tid = pick(rng, toolIds)
        const status = pick(rng, ['in_progress', 'completed', 'failed'])
        expectedTools.set(tid, status)
        frames.push({ method: 'session/update', params: { sessionId: childId, update: { sessionUpdate: 'tool_call_update', toolCallId: tid, name: 'read_file', kind: 'read', title: 'Read', status } } })
      } else {
        const isUser = rng() < 0.3
        frames.push({ method: 'session/update', params: { sessionId: childId, update: { sessionUpdate: isUser ? 'user_message_chunk' : 'agent_message_chunk', messageId: `m${i % 4}`, content: { type: 'text', text: `msg-${i}` } } } })
      }
    }
    frames.push({ id: 1, result: { cwd: mismatchCwd ? '/' : cwd } })
    const res = await readAgyAgentHistory({
      options: { childSessionId: childId, childId: 'card', cwd, name: 'Worker', turnStatus: 'running' },
      setup: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      setupDeadline() {},
      send: () => 1,
      next: async () => frames.shift(),
      unsupported() {},
    })
    const json = JSON.stringify(res)
    assert.equal(json.includes('FOREIGN_LEAK'), false)
    assert.equal(json.includes('THOUGHT_LEAK'), false)
    if (mismatchCwd) {
      assert.deepEqual(res.agents, [])
    } else {
      assert.equal(res.agents.length, 1)
      const agent = res.agents[0]
      assert.ok(agent.messages.length <= workLimits.historyRows)
      if (!agent.truncated) {
        const stepCount = agent.messages.filter(m => m.role === 'step').length
        assert.equal(stepCount, expectedTools.size, `trial ${trial}: duplicate step rows emitted`)
        const anyRunning = [...expectedTools.values()].some(st => !['completed', 'failed'].includes(st))
        if (anyRunning) assert.equal(agent.status, 'running', `trial ${trial}: running tool must keep agent running`)
      }
    }
  }
})

test('property: agy transcript tailer handles chunk boundaries, partial lines, corrupt JSON, symlink refusal, and rotation', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cf-acp-prop-tail-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'transcript.jsonl')
  const sym = join(dir, 'link.jsonl')
  const realTarget = join(dir, 'target.jsonl')
  writeFileSync(realTarget, JSON.stringify({ type: 'GENERIC', content: 'Created the following subagent:\n{"conversationId":"' + uuid(0x6000, 1) + '"}' }) + '\n')
  symlinkSync(realTarget, sym)
  assert.equal(readAgyTranscriptEntries(sym), null)
  assert.deepEqual(createAgyTranscriptTailer(sym).poll(), { events: [], reset: false })

  writeFileSync(file, '')
  const tailer = createAgyTranscriptTailer(file)
  const rng = makeRng(0xac910008)
  let expectedCreated = 0
  let collected = []

  for (let step = 0; step < 30; step++) {
    const id = uuid(0x6100, step + 1)
    const good = JSON.stringify({ type: 'GENERIC', content: `Created the following subagent:\n${JSON.stringify({ conversationId: id })}` })
    const bad = '{not valid json'
    const partial = JSON.stringify({ type: 'GENERIC', content: `Created the following subagent:\n${JSON.stringify({ conversationId: uuid(0x6200, step + 1) })}` })
    if (step === 15) {
      const rotated = join(dir, 'transcript-new.jsonl')
      writeFileSync(rotated, good + '\n')
      renameSync(rotated, file)
      const poll = tailer.poll()
      assert.equal(poll.reset, true)
      collected = poll.events.filter(e => e.kind === 'created').map(e => e.sessionId)
      expectedCreated = 1
      continue
    }
    const piece = rng() < 0.3 ? `\n${bad}\n${good}\n` : `${good}\n`
    appendFileSync(file, piece)
    expectedCreated++
    const half = partial.slice(0, Math.floor(partial.length / 2))
    const rest = partial.slice(half.length) + '\n'
    appendFileSync(file, half)
    const p1 = tailer.poll()
    assert.equal(p1.reset, false)
    for (const e of p1.events) if (e.kind === 'created') collected.push(e.sessionId)
    assert.equal(collected.length, expectedCreated, 'partial trailing line must not be emitted before newline')
    appendFileSync(file, rest)
    expectedCreated++
    const p2 = tailer.poll()
    for (const e of p2.events) if (e.kind === 'created') collected.push(e.sessionId)
    assert.equal(collected.length, expectedCreated)
  }
  assert.equal(new Set(collected).size, collected.length)

  // Verify direct parser handles malformed inputs without throwing.
  for (const weird of [null, undefined, 42, 'str', [], {}, { type: 'PLANNER_RESPONSE', tool_calls: [null, { name: 'swarm', args: 'bad' }] }]) {
    assert.doesNotThrow(() => parseAgyTranscriptLine(weird, 0, workLimits))
  }
})
