// Permanent fixed-seed property tests for Codex protocol & Computer Use modules.
// Independent in-memory oracles only. No CLI, API, account, network or filesystem access.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { computerAccess, projectComputer } from '../../algorithms/codex-computer.ts'
import { codexAgents } from '../codex-agents.ts'
import { handleCodexApproval } from '../codex-approval.ts'
import { readAgentHistory } from '../codex-history.ts'
import { createCodexMultiplexer, THREAD_UNLOAD_UNCONFIRMED_CODE } from '../codex-multiplexer.ts'
import { codexSteps, publicChildItem } from '../codex-steps.ts'
import { threadParams } from '../codex.ts'
import { runTurn } from '../index.ts'
import { createFrameDecoder, frames, SessionTransport } from '../rpc.ts'

const limits = DESKTOP.work
const cwd = '/workspace/prop-project'

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rand, items) => items[Math.floor(rand() * items.length)]
const randInt = (rand, min, max) => min + Math.floor(rand() * (max - min + 1))

const ONCE_RE = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i
const PERSIST_RE = /session|always|permanent|forever|persistent/i
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u

test('Property: computerAccess never grants persistence and projectComputer obeys surface precedence', () => {
  const rand = mulberry32(0x101c0da)
  const modes = ['form', 'url', 'openai/userVerification', '', null, undefined]
  const keys = ['approval', 'persist', 'remember_session', 'alwaysAllow', 'choice', 'note', '__proto__']
  const boolTitles = ['Allow once', 'Always allow', 'Remember for session', 'Permanent access', '']
  const optionPools = [
    ['once', 'session', 'always'],
    ['allow_once', 'allow_always'],
    ['accept-this-time', 'decline'],
    ['session', 'always'],
    ['approve', 'deny'],
    ['', 'never'],
    [123, 'once'],
  ]

  for (let i = 0; i < 1000; i++) {
    const mode = pick(rand, modes)
    const propCount = randInt(rand, 0, 4)
    const properties = {}
    const required = []
    for (let j = 0; j < propCount; j++) {
      const k = pick(rand, keys)
      const kind = pick(rand, ['bool', 'enum', 'oneOf', 'plainString', 'number', 'badObj'])
      if (kind === 'bool') {
        properties[k] = { type: 'boolean', title: pick(rand, boolTitles), default: true }
      } else if (kind === 'enum') {
        properties[k] = { type: 'string', enum: pick(rand, optionPools) }
      } else if (kind === 'oneOf') {
        properties[k] = { oneOf: pick(rand, optionPools).map(c => ({ const: c })) }
      } else if (kind === 'plainString') {
        properties[k] = { type: 'string' }
      } else if (kind === 'number') {
        properties[k] = { type: 'number', enum: ['once'] }
      } else {
        properties[k] = null
      }
      if (rand() < 0.5) required.push(k)
    }
    if (rand() < 0.08) required.push('missing_key')

    const out = computerAccess({ mode, requestedSchema: { type: 'object', properties, required } })
    if (mode !== 'form') {
      assert.equal(out, undefined)
      continue
    }
    // Independent oracle.
    let expectedOk = true
    const expected = {}
    for (const [k, field] of Object.entries(properties)) {
      if (!field || typeof field !== 'object') { expectedOk = false; break }
      if (field.type === 'boolean' && (k.toLowerCase() === 'persist' || PERSIST_RE.test(k) || PERSIST_RE.test(field.title ?? ''))) {
        expected[k] = false
        continue
      }
      const vals = Array.isArray(field.oneOf) ? field.oneOf.map(o => o?.const) : field.enum
      if (!Array.isArray(vals) || (field.type != null && field.type !== 'string')) { expectedOk = false; break }
      const hit = vals.find(v => typeof v === 'string' && ONCE_RE.test(v.trim()))
      if (!hit) { expectedOk = false; break }
      expected[k] = hit
    }
    if (expectedOk && required.some(r => !Object.hasOwn(expected, r))) expectedOk = false

    if (!expectedOk) assert.equal(out, undefined)
    else {
      assert.deepEqual(out, { action: 'accept', content: expected })
      for (const value of Object.values(out.content)) {
        if (typeof value === 'boolean') assert.equal(value, false)
        else assert.match(value.trim(), ONCE_RE)
      }
    }
  }

  // Surface precedence and appId clearing.
  for (let i = 0; i < 300; i++) {
    const prevKind = pick(rand, [undefined, 'computer', 'web', 'mcp'])
    const previous = prevKind ? { kind: prevKind, title: 'Prev', summary: 'old', appId: 'com.apple.finder' } : undefined
    const surfaceKind = pick(rand, [undefined, 'browserUse', 'computerUse'])
    const appKind = pick(rand, [undefined, 'appId', 'displayName', 'other'])
    const rawAppId = pick(rand, ['com.apple.safari', '../../etc/passwd', 'bad id', 'com.example.App'])
    const server = pick(rand, ['cua_repl', 'computer-use', 'unified-computer-use', 'node_repl', 'docs'])
    const tool = pick(rand, ['js', 'lookup'])
    const code = pick(rand, ['1 + 1', 'sky.click()', 'import("@oai/sky")'])
    const item = {
      server, tool,
      arguments: { title: rand() < 0.5 ? 'Act' : '', code },
      ...(surfaceKind && {
        result: {
          _meta: {
            'codex/toolSurface': {
              kind: surfaceKind,
              browserFamily: 'Safari',
              ...(appKind && { app: { kind: appKind, appId: rawAppId, displayName: 'Mail' } }),
            },
          },
        },
      }),
    }
    const res = projectComputer(item, previous, limits)
    if (surfaceKind === 'browserUse' || (!surfaceKind && prevKind === 'web')) {
      assert.equal(res?.kind, 'web')
    } else if (res) {
      assert.equal(res.kind, 'computer')
      if (surfaceKind === 'computerUse' && appKind && appKind !== 'appId') assert.equal(res.appId, undefined)
      if (res.appId) assert.match(res.appId, /^[A-Za-z0-9._-]+$/)
    } else {
      assert.notEqual(surfaceKind, 'computerUse')
      assert.ok(!['cua_repl', 'computer-use', 'unified-computer-use'].includes(server))
      assert.ok(!(server === 'node_repl' && tool === 'js' && code !== '1 + 1'))
    }
  }
})

test('Property: approval previews stay isolated per connection, thread, turn and item; bad requests fail closed', async () => {
  const rand = mulberry32(0x2026a99)
  const threads = ['parent', 'child-a', 'child-b']
  const turns = ['t1', 't2']
  const items = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9', 'i10']
  const rpcs = [0, 1].map(idx => {
    const prompts = []
    let answer
    let pending
    let seq = 0
    const rpc = {
      idx,
      identity: { sessionId: 'parent' },
      options: {
        canApprove: () => true,
        approve: prompt => { prompts.push(prompt); return answer },
      },
      handle(_msg, fallback, cb) {
        pending = Promise.resolve().then(cb).catch(() => fallback.result)
      },
      prompts,
      notify(method, params) {
        assert.equal(handleCodexApproval(rpc, { method, params }, true), false)
      },
      async request(method, params, choice, matches = true) {
        answer = choice
        assert.equal(handleCodexApproval(rpc, { id: ++seq, method, params }, matches), true)
        return pending
      },
    }
    return rpc
  })

  // Independent FIFO cache oracle keyed by [rpcIdx, threadId, turnId, itemId].
  const oracle = [new Map(), new Map()]
  const key = (threadId, turnId, itemId) => JSON.stringify([threadId, turnId, itemId])
  const setOracle = (idx, k, val) => {
    const m = oracle[idx]
    m.delete(k)
    if (m.size >= limits.maxPending) m.delete(m.keys().next().value)
    m.set(k, val)
  }

  for (let step = 0; step < 500; step++) {
    const rpc = pick(rand, rpcs)
    const threadId = pick(rand, threads)
    const turnId = pick(rand, turns)
    const itemId = pick(rand, items)
    const k = key(threadId, turnId, itemId)
    const op = rand()

    if (op < 0.28) {
      const diff = `patch-${step}`
      const method = rand() < 0.5 ? 'item/started' : 'item/fileChange/patchUpdated'
      const params = method === 'item/started'
        ? { threadId, turnId, item: { id: itemId, type: 'fileChange', changes: [{ path: '/p/f.txt', kind: { type: 'update' }, diff }] } }
        : { threadId, turnId, itemId, changes: [{ path: '/p/f.txt', kind: { type: 'update' }, diff }] }
      rpc.notify(method, params)
      setOracle(rpc.idx, k, diff)
    } else if (op < 0.42) {
      const method = rand() < 0.5 ? 'item/completed' : 'item/started'
      const type = method === 'item/completed' ? 'fileChange' : 'commandExecution'
      rpc.notify(method, { threadId, turnId, item: { id: itemId, type } })
      oracle[rpc.idx].delete(k)
    } else if (op < 0.68) {
      const matches = rand() < 0.85
      const before = rpc.prompts.length
      const res = await rpc.request('item/fileChange/requestApproval', { threadId, turnId, itemId }, 'accept', matches)
      if (!matches) {
        assert.deepEqual(res, { decision: 'decline' })
        assert.equal(rpc.prompts.length, before)
      } else {
        assert.deepEqual(res, { decision: 'accept' })
        const detail = rpc.prompts.at(-1).detail
        const expectedDiff = oracle[rpc.idx].get(k)
        if (expectedDiff) assert.ok(detail.includes(expectedDiff), `missing expected diff ${expectedDiff} in ${detail}`)
        else assert.ok(detail.includes('Codex 未提供变更预览'), `unexpected leaked preview in ${detail}`)
        // Confirm no foreign patch id sneaks in.
        const match = detail.match(/patch-\d+/)
        if (match) assert.equal(match[0], expectedDiff)
      }
    } else {
      const badKind = pick(rand, ['dup', 'bidi', 'humanSession', 'execWithNet', 'wrongHost', 'noMatches', 'computer'])
      const before = rpc.prompts.length
      let method = 'item/commandExecution/requestApproval'
      let params
      let choice = 'accept'
      let matches = true
      if (badKind === 'dup') params = { threadId, turnId, itemId, command: 'ls', availableDecisions: ['accept', 'accept'] }
      else if (badKind === 'bidi') params = { threadId, turnId, itemId, command: 'ls\u202e' }
      else if (badKind === 'humanSession') {
        params = { threadId, turnId, itemId, kind: 'humanCommand', command: 'ls', availableDecisions: ['acceptForSession', 'decline'] }
        choice = 'acceptForSession'
      } else if (badKind === 'execWithNet') {
        params = {
          threadId, turnId, itemId, command: null,
          networkApprovalContext: { host: 'a.test', protocol: 'https' },
          availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ['ls'] } }],
        }
        choice = 'execPolicy'
      } else if (badKind === 'wrongHost') {
        params = {
          threadId, turnId, itemId, command: null,
          networkApprovalContext: { host: 'a.test', protocol: 'https' },
          availableDecisions: [{ applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'b.test', action: 'allow' } } }],
        }
        choice = 'allow'
      } else if (badKind === 'noMatches') {
        params = { threadId, turnId, itemId, command: 'ls' }
        matches = false
      } else {
        method = 'mcpServer/elicitation/request'
        params = {
          threadId, turnId: null, serverName: 'cua_repl', mode: 'form', message: 'Allow?',
          requestedSchema: { type: 'object', properties: { p: { type: 'string', enum: ['always'] } }, required: ['p'] },
        }
      }
      const res = await rpc.request(method, params, choice, matches)
      if (badKind === 'computer') assert.deepEqual(res, { action: 'cancel' })
      else assert.deepEqual(res, { decision: 'decline' })
      if (badKind !== 'humanSession' && badKind !== 'execWithNet' && badKind !== 'wrongHost') {
        assert.equal(rpc.prompts.length, before)
      } else if (rpc.prompts.length > before) {
        assert.ok(!CONTROL_RE.test(rpc.prompts.at(-1).detail))
      }
    }
  }
})

test('Property: codexAgents preserves provisional gating, unique invocationIds, cross-parent isolation and status precedence', () => {
  const rand = mulberry32(0x303a9e7)
  const seenInvocations = new Set()

  for (let trial = 0; trial < 200; trial++) {
    const events = []
    const rpc = { options: { cwd }, emit: event => events.push(event) }
    const agents = {
      A: codexAgents(rpc, 'parent', 'root-A'),
      B: codexAgents(rpc, 'parent', 'root-B'),
    }
    const oracle = {
      A: { exists: false, linked: false, provisional: false, turn: null, done: false, verified: false, status: 'running', requested: null, expected: null, closed: false, legacy: false },
      B: { exists: false, linked: false, provisional: false, turn: null, done: false, verified: false, status: 'running', requested: null, expected: null, closed: false, legacy: false },
    }
    const invByParent = { A: new Set(), B: new Set() }
    let seq = 0

    for (let step = 0; step < 30; step++) {
      const pKey = pick(rand, ['A', 'B'])
      const rootTurn = pKey === 'A' ? 'root-A' : 'root-B'
      const st = oracle[pKey]
      const ag = agents[pKey]
      const beforeLen = events.length
      const op = rand()

      if (op < 0.2) {
        const id = `act-${++seq}`
        const isProv = !st.exists || (st.done && (!st.verified || !st.turn || (st.linked && st.requested !== id)))
        ag.emit({ type: 'subAgentActivity', kind: 'interacted', id, agentThreadId: 'kid', agentPath: '/root/kid' })
        if (isProv) {
          st.exists = true; st.provisional = true; st.linked = false; st.turn = null; st.done = false; st.verified = false; st.status = 'running'; st.closed = false; st.expected = null; st.requested = id
        } else {
          if (st.done && st.requested && st.requested !== id) {
            st.turn = null; st.done = false; st.verified = false; st.status = 'running'; st.closed = false; st.expected = null; st.linked = false
          }
          st.requested = id
          st.linked = true
        }
        // A provisional interaction must emit zero events!
        if (st.provisional) assert.equal(events.length, beforeLen)
      } else if (op < 0.35) {
        const id = `start-${++seq}`
        ag.emit({ type: 'subAgentActivity', kind: 'started', id, agentThreadId: 'kid', agentPath: '/root/kid' })
        if (!st.exists || (st.done && st.requested && st.requested !== id)) {
          st.exists = true; st.turn = null; st.done = false; st.verified = false; st.status = 'running'; st.closed = false; st.expected = null; st.linked = false
        }
        st.provisional = false
        st.requested = id
        st.linked = true
      } else if (op < 0.52) {
        const turn = `ct-${++seq}`
        const r = rand()
        const rt = r < 0.45 ? rootTurn : r < 0.75 ? undefined : (pKey === 'A' ? 'root-B' : 'root-A')
        const prevTurn = st.turn
        const accepted = ag.matches({ method: 'turn/started', params: { threadId: 'kid', turn: { id: turn, rootTurnId: rt } } })
        if (rt && rt !== rootTurn) assert.equal(accepted, false, 'cross-parent turn/started must be rejected')
        if (rt === undefined && (!st.requested || st.provisional) && !prevTurn) {
          assert.equal(accepted, false, 'rootless turn/started cannot claim provisional or unrequested run')
        }
        const rootMatches = rt === rootTurn
        if (rootMatches || (st.requested && !st.provisional && rt === undefined)) {
          if (st.done && rootMatches && prevTurn !== turn) {
            st.exists = true; st.turn = turn; st.done = false; st.verified = true
            st.requested = null; st.linked = false; st.provisional = false; st.closed = false; st.status = 'running'; st.expected = null
          } else if (!prevTurn && !st.expected) {
            st.exists = true; st.turn = turn; st.done = false
            if (rootMatches) { st.verified = true; if (st.provisional) { st.provisional = false; st.linked = true } }
            else st.verified = false
          }
        }
        if (accepted) assert.equal(st.requested != null && st.verified && !st.closed && !st.done, true)
      } else if (op < 0.68) {
        const targetParent = rand() < 0.5 ? 'root-A' : 'root-B'
        const targetTurn = st.turn ?? `unknown-${seq}`
        const accepted = ag.matches({
          id: ++seq,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: 'kid', turnId: targetTurn, rootTurnId: targetParent, itemId: 's', command: 'pwd' },
        })
        if (targetParent !== rootTurn) assert.equal(accepted, false)
        if (!st.requested || st.provisional || st.closed || st.done || targetTurn !== st.turn) {
          assert.equal(accepted, false)
        }
      } else if (op < 0.84) {
        const turnId = st.turn ?? `none-${seq}`
        const secret = 'PRIVATE_SECRET_' + seq
        ag.matches({
          method: 'item/completed',
          params: {
            threadId: 'kid', turnId,
            item: pick(rand, [
              { id: `u-${seq}`, type: 'userMessage', content: [{ type: 'text', text: 'ok' }] },
              { id: `r-${seq}`, type: 'reasoning', summary: [], content: [secret] },
              { id: `m-${seq}`, type: 'agentMessage', text: secret, moderation: { display: { mode: 'hide' } } },
              { id: `h-${seq}`, type: 'hookPrompt', fragments: [secret] },
            ]),
          },
        })
        ag.matches({ method: 'rawResponseItem/completed', params: { threadId: 'kid', turnId, item: { id: `raw-${seq}`, type: 'agentMessage', text: secret } } })
        assert.ok(!JSON.stringify(events.slice(beforeLen)).includes(secret))
      } else {
        const term = pick(rand, ['completed', 'failed', 'interrupted'])
        if (rand() < 0.5 && st.turn) {
          const alreadyDone = st.done
          ag.matches({ method: 'turn/completed', params: { threadId: 'kid', turn: { id: st.turn, rootTurnId: rootTurn, status: term, items: [] } } })
          if (!alreadyDone) {
            st.done = true
            st.status = term === 'interrupted' ? 'cancelled' : term
          }
          const childFinal = st.status
          // Parent activity completion after child turn/completed MUST NOT overwrite child status!
          const otherKind = st.status === 'completed' ? 'failed' : 'completed'
          ag.emit({ type: 'subAgentActivity', kind: otherKind, id: `parent-end-${seq}`, agentThreadId: 'kid' })
          const last = events.findLast(e => e.type === 'agent' && e.nativeTurnId === rootTurn)
          if (last) assert.equal(last.status, childFinal)
        } else {
          ag.emit({ type: 'subAgentActivity', kind: term, id: `parent-end-${seq}`, agentThreadId: 'kid' })
          st.exists = true
          st.linked = true
          if (!st.done) { st.status = term === 'interrupted' ? 'cancelled' : term; st.closed = st.status !== 'running' }
        }
      }

      for (const ev of events.slice(beforeLen)) {
        assert.equal(ev.type, 'agent')
        if (ev.nativeTurnId === 'root-A') invByParent.A.add(ev.invocationId)
        else invByParent.B.add(ev.invocationId)
      }
    }
    for (const id of invByParent.A) assert.equal(invByParent.B.has(id), false, 'invocationId leaked across parents')
    for (const id of invByParent.A) seenInvocations.add(id)
    for (const id of invByParent.B) seenInvocations.add(id)
  }
  assert.ok(seenInvocations.size > 0)
})

test('Property: codexSteps enforces buffer bounds, secret redaction, mixed action safety, pendingScript gating and surface reset', () => {
  const rand = mulberry32(0x40457e9)
  for (let trial = 0; trial < 300; trial++) {
    const events = []
    const steps = codexSteps(
      { options: { cwd, background: true }, emit: e => events.push(e) },
      { matches: () => false, emit() {}, childTurn: () => undefined },
    )
    const id = `item-${trial}`
    const op = trial % 5

    if (op === 0) {
      // Buffer bounding preserves head and tail without exceeding 2 * maxStepChars.
      const head = 'HEAD_' + trial + '_'
      const tail = '_TAIL_' + trial
      steps({ method: 'item/started', params: { item: { id, type: 'commandExecution', command: 'run' } } })
      steps({ method: 'item/commandExecution/outputDelta', params: { itemId: id, delta: head + 'x'.repeat(randInt(rand, 1000, limits.maxStepChars * 3)) } })
      steps({ method: 'item/commandExecution/outputDelta', params: { itemId: id, delta: tail } })
      steps({ method: 'item/completed', params: { item: { id, type: 'commandExecution', command: 'run', aggregatedOutput: null, exitCode: 0 } } })
      const final = events.at(-1)
      assert.ok(final.detail.length <= 2 * limits.maxStepChars)
      assert.ok(final.detail.startsWith(head) && final.detail.endsWith(tail))
      const countBefore = events.length
      steps({ method: 'item/commandExecution/outputDelta', params: { itemId: id, delta: 'LATE' } })
      assert.equal(events.length, countBefore)
    } else if (op === 1) {
      // Mixed commandActions must stay 'command'.
      const actions = [{ type: 'read', path: cwd + '/a.txt' }, { type: pick(rand, ['unknown', 'search', 'listFiles']) }]
      const item = publicChildItem({ id, type: 'commandExecution', command: 'cat a.txt | tee b.txt', commandActions: actions, status: 'completed' }, cwd)
      assert.equal(item.kind, 'command')
    } else if (op === 2) {
      // Secret keys and _meta redacted in generic tool serialization.
      const secretKey = pick(rand, ['authorization', 'apiKey', 'api_key', 'password', 'cookie', 'secret', 'token', 'access_token', 'refresh_token'])
      const secretVal = 'TOP_SECRET_' + trial
      const item = publicChildItem({
        id, type: 'mcpToolCall', server: 'docs', tool: 'fetch',
        arguments: { [secretKey]: secretVal, _meta: { leak: secretVal }, ok: 'visible' },
        status: 'completed',
      }, cwd)
      assert.ok(!item.text.includes(secretVal))
      assert.ok(item.text.includes('visible'))
    } else if (op === 3) {
      // Pending REPL script hides code & progress until completed surface resets row.
      const code = 'PRIVATE_CODE_' + trial
      const prog = 'PRIVATE_PROG_' + trial
      steps({ method: 'item/started', params: { item: { id, type: 'dynamicToolCall', namespace: 'node_repl', tool: 'js', arguments: { code, title: 'Step' } } } })
      steps({ method: 'item/mcpToolCall/progress', params: { itemId: id, message: prog } })
      steps({
        method: 'item/completed',
        params: {
          item: {
            id, type: 'dynamicToolCall', namespace: 'node_repl', tool: 'js', arguments: null, status: 'completed',
            result: { _meta: { 'codex/toolSurface': { kind: pick(rand, ['computerUse', 'browserUse']), app: { kind: 'appId', appId: 'com.apple.finder' } } } },
          },
        },
      })
      const final = events.at(-1)
      assert.ok(!JSON.stringify(events).includes(code))
      assert.ok(!JSON.stringify(events).includes(prog))
      assert.equal(final.detail, '')
      assert.equal(final.backgroundKind, undefined)
    } else {
      // turn/diff/updated suppresses fallback edit diff at turn/completed.
      const hasExplicit = rand() < 0.5
      steps({ method: 'item/completed', params: { item: { id, type: 'fileChange', status: 'completed', changes: [{ path: cwd + '/a.txt', kind: { type: 'update' }, diff: '-1\n+2' }] } } })
      if (hasExplicit) steps({ method: 'turn/diff/updated', params: { diff: 'EXPLICIT' } })
      steps({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
      const diffs = events.filter(e => e.type === 'diff')
      assert.deepEqual(diffs.map(d => d.text), hasExplicit ? ['EXPLICIT'] : ['--- a/a.txt\n+++ b/a.txt\n-1\n+2'])
    }
  }
})

test('Property: readAgentHistory never calls thread/resume, rejects cycles/ambiguity and scopes prior turns', async () => {
  const rand = mulberry32(0x5051157)
  for (let trial = 0; trial < 150; trial++) {
    const mode = pick(rand, ['ok', 'cycleCursor', 'ambiguousTime', 'wrongCwd', 'wrongParent', 'futureOnly', 'interrupted'])
    const parentTurns = [
      { id: 'p0', status: 'completed', completedAt: 10 },
      { id: 'p1', status: 'completed', completedAt: 50 },
      ...(mode === 'ambiguousTime' ? [{ id: 'p1b', status: 'completed', completedAt: 51 }] : []),
      { id: 'p2', status: 'completed', completedAt: 90 },
    ]
    const childTurns = [
      { id: 'c0', rootTurnId: 'p0', status: 'completed' },
      { id: 'c1', rootTurnId: 'p1', status: mode === 'interrupted' ? 'interrupted' : 'completed' },
      { id: 'c2', rootTurnId: 'p2', status: 'completed' },
    ]
    const parentItems = [
      { item: { type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/c', id: 's' }, turnId: 'p1' },
      { item: { type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child', id: 'subagent-completed-c1' }, turnId: 'p1' },
    ]
    const childItemsByTurn = new Map([
      ['c0', [{ item: { type: 'agentMessage', id: 'm0', text: 'PRIOR_TURN' }, turnId: 'c0' }]],
      ['c1', [{ item: { type: 'agentMessage', id: 'm1', text: 'CURRENT_TURN' }, turnId: 'c1' }]],
      ['c2', [{ item: { type: 'agentMessage', id: 'm2', text: 'FUTURE_TURN' }, turnId: 'c2' }]],
    ])
    const includePrior = rand() < 0.5
    const rpc = {
      options: {
        sessionId: 'root', cwd,
        nativeTurnId: mode === 'ambiguousTime' ? null : 'p1',
        completedAt: 50500,
        steps: mode === 'ambiguousTime' ? [{ title: '等待子智能体', startedAt: 50000 }] : [],
        earlierTurns: includePrior ? [{ nativeTurnId: 'p0' }, { nativeTurnId: 'p2' }] : [],
      },
      notify() {},
      async setup(method, params) {
        assert.notEqual(method, 'thread/resume', 'readAgentHistory must never resume a thread')
        if (method === 'initialize') return {}
        if (method === 'thread/read') {
          if (params.threadId === 'root') return { thread: { id: 'root', cwd } }
          return {
            thread: {
              id: 'child',
              cwd: mode === 'wrongCwd' ? '/other' : cwd,
              parentThreadId: mode === 'wrongParent' ? 'other' : 'root',
            },
          }
        }
        if (method === 'thread/turns/list') {
          if (mode === 'cycleCursor') return { data: parentTurns, nextCursor: 'same' }
          return { data: params.threadId === 'root' ? parentTurns : childTurns, nextCursor: null }
        }
        if (method === 'thread/items/list') {
          if (params.threadId === 'root') return { data: parentItems, nextCursor: null }
          return { data: childItemsByTurn.get(params.turnId) ?? [], nextCursor: null }
        }
        throw new Error('unexpected ' + method)
      },
    }
    const res = await readAgentHistory(rpc)
    assert.equal(res.status, 'completed')
    if (mode === 'cycleCursor' || mode === 'ambiguousTime' || mode === 'wrongCwd' || mode === 'wrongParent') {
      assert.deepEqual(res.agents, [], mode)
    } else {
      assert.equal(res.agents.length, 1, mode)
      const texts = res.agents[0].messages.map(m => m.text)
      assert.ok(!texts.includes('FUTURE_TURN'))
      assert.deepEqual(texts, includePrior ? ['PRIOR_TURN', 'CURRENT_TURN'] : ['CURRENT_TURN'])
      assert.equal(res.agents[0].status, mode === 'interrupted' ? 'cancelled' : 'completed')
    }
  }
})

test('Property: codex driver startup buffering preserves FIFO order, hides raw errors, rejects unknown turn status and gates steers', async () => {
  const rand = mulberry32(0x606d123)
  function makePair() {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    })
    const sent = []
    const decode = createFrameDecoder(false)
    const waiters = []
    child.stdin.on('data', chunk => {
      for (const msg of decode(chunk)) {
        sent.push(msg)
        const idx = waiters.findIndex(w => w.match(msg))
        if (idx !== -1) waiters.splice(idx, 1)[0].resolve(msg)
      }
    })
    const waitFor = match => {
      const hit = sent.find(match)
      if (hit) return Promise.resolve(hit)
      return new Promise(resolve => waiters.push({ match, resolve }))
    }
    const send = (...msgs) => child.stdout.write(msgs.map(m => JSON.stringify(m) + '\n').join(''))
    return { child, sent, waitFor, send }
  }

  // Startup burst FIFO order (exercises head-index buffered queue).
  for (let trial = 0; trial < 20; trial++) {
    const p = makePair()
    const events = []
    const count = randInt(rand, 80, 200)
    let steerFn
    const done = runTurn({
      provider: 'codex', cwd, text: 'hello', child: p.child,
      onEvent: e => events.push(e),
      onSteerReady: fn => { steerFn = fn },
    })
    p.send({ id: (await p.waitFor(m => m.method === 'initialize')).id, result: {} })
    p.send({ id: (await p.waitFor(m => m.method === 'thread/start')).id, result: { thread: { id: 's1', cwd } } })
    const startReq = await p.waitFor(m => m.method === 'turn/start')
    // Emit burst BEFORE turn/start ACK.
    const burst = []
    for (let i = 0; i < count; i++) {
      burst.push({ method: 'item/agentMessage/delta', params: { threadId: 's1', turnId: 't1', itemId: 'm1', delta: `[${i}]` } })
    }
    // Also inject a stale wrong-turn frame that must be ignored.
    burst.push({ method: 'item/agentMessage/delta', params: { threadId: 's1', turnId: 'stale', itemId: 'm1', delta: '[WRONG]' } })
    p.send(...burst)
    p.send({ id: startReq.id, result: { turn: { id: 't1' } } })
    await new Promise(resolve => setImmediate(resolve))
    // Steer confirmation race: wrong turn userMessage must not confirm; error drops unconfirmed steer.
    assert.ok(steerFn)
    steerFn('st-ok', 'follow1')
    steerFn('st-fail', 'follow2')
    const steerReqs = []
    while (steerReqs.length < 2) {
      const hit = p.sent.filter(m => m.method === 'turn/steer')
      if (hit.length >= 2) { steerReqs.push(...hit); break }
      await new Promise(resolve => setImmediate(resolve))
    }
    p.send(
      { method: 'item/completed', params: { threadId: 's1', turnId: 'stale', item: { id: 'u0', type: 'userMessage', clientId: 'st-fail' } } },
      { method: 'item/completed', params: { threadId: 's1', turnId: 't1', item: { id: 'u1', type: 'userMessage', clientId: 'st-ok' } } },
      { id: steerReqs[1].id, error: { code: -32600, message: 'SECRET_ERR' } },
      { method: 'turn/completed', params: { threadId: 's1', turnId: 't1', turn: { id: 't1', status: trial === 0 ? 'mysteryStatus' : 'completed' } } },
    )
    const outcome = await done
    if (trial === 0) {
      assert.equal(outcome.status, 'unknown')
    } else {
      assert.equal(outcome.status, 'completed')
      const deltas = events.filter(e => e.type === 'delta').map(e => e.text)
      assert.deepEqual(deltas, Array.from({ length: count }, (_, i) => `[${i}]`))
      assert.deepEqual(events.filter(e => e.type === 'steered').map(e => e.id), ['st-ok'])
      assert.deepEqual(events.filter(e => e.type === 'steerFailed').map(e => e.id), ['st-fail'])
      assert.ok(!JSON.stringify(outcome).includes('SECRET_ERR'))
    }
  }

  // Resume error mapping (-32600 writer / rollout / -32002 with & without config) never exposes raw text.
  for (const [err, cfg, expectExclusive, expectSnippet] of [
    [{ code: -32600, message: 'Thread already has an active writer SECRET_PATH' }, undefined, false, '占用'],
    [{ code: -32600, message: 'no rollout found for thread id SECRET_ID' }, undefined, false, '历史记录'],
    [{ code: THREAD_UNLOAD_UNCONFIRMED_CODE, message: 'unconfirmed' }, { 'shell_environment_policy.set.CHONKYFISH_WORK_THREAD': 'x' }, true, null],
    [{ code: THREAD_UNLOAD_UNCONFIRMED_CODE, message: 'unconfirmed' }, undefined, false, String(THREAD_UNLOAD_UNCONFIRMED_CODE)],
  ]) {
    const p = makePair()
    const done = runTurn({ provider: 'codex', cwd, sessionId: 's1', text: 'hi', child: p.child, codexThreadConfig: cfg, onEvent() {} })
    p.send({ id: (await p.waitFor(m => m.method === 'initialize')).id, result: {} })
    if (cfg) {
      p.send({ id: (await p.waitFor(m => m.method === 'config/read')).id, result: { config: { shell_environment_policy: {} }, layers: [] } })
    }
    p.send({ id: (await p.waitFor(m => m.method === 'thread/resume')).id, error: err })
    const res = await done
    if (expectExclusive) assert.deepEqual(res, { forceExclusive: true })
    else {
      assert.equal(res.status, 'failed')
      assert.ok(res.error.includes(expectSnippet))
      assert.ok(!res.error.includes('SECRET_'))
    }
  }
  assert.throws(() => threadParams({ cwd, codexThreadConfig: [] }))
})

test('Property: multiplexer frameBytes matches JSON UTF-8 byte length exactly and child-turn index matches flat oracle', async () => {
  const rand = mulberry32(0x707f8a1)
  const helloParams = { clientInfo: { name: 'cf' }, capabilities: {} }
  const strParts = [
    'abc', '"', '\\', '\n', '\r', '\t', '\b', '\f', '\x00', '\x1f',
    'é', 'Ω', '你好', '🐟', '\ud800', '\udfff', '\ud83dX',
  ]
  const randStr = () => {
    const n = randInt(rand, 0, 8)
    let out = ''
    for (let i = 0; i < n; i++) out += pick(rand, strParts)
    return out
  }
  const randVal = depth => {
    if (depth > 3) return pick(rand, [null, true, false, 0, -0, 42, -3.5, 'x', '\ud800', '🐟'])
    const k = randInt(rand, 0, 7)
    if (k === 0) return null
    if (k === 1) return rand() < 0.5
    if (k === 2) return pick(rand, [0, -0, 1, -12345, 1.25e10, NaN, Infinity, -Infinity])
    if (k === 3) return randStr()
    if (k === 4) return Array.from({ length: randInt(rand, 0, 4) }, () => rand() < 0.15 ? undefined : randVal(depth + 1))
    const obj = rand() < 0.1 ? Object.create(null) : {}
    const n = randInt(rand, 0, 4)
    for (let i = 0; i < n; i++) obj[randStr() || ('k' + i)] = rand() < 0.15 ? undefined : randVal(depth + 1)
    return obj
  }

  // Verify exact byte accounting across 200 random payloads packed into real frameQueue overflow boundaries.
  const packed = []
  let packedBytes = 0
  for (let i = 0; i < 200; i++) {
    const frame = { method: 'item/agentMessage/delta', params: { threadId: 'T1', payload: randVal(0) } }
    packed.push(frame)
    packedBytes += Buffer.byteLength(JSON.stringify(frame))
  }
  const padLen = limits.maxFrameBytes - packedBytes
  const baseFiller = { method: 'item/agentMessage/delta', params: { threadId: 'T1', p: '' } }
  const overhead = Buffer.byteLength(JSON.stringify(baseFiller))
  assert.ok(padLen > overhead)
  for (const extraByte of [false, true]) {
    const child = Object.assign(new EventEmitter(), {
      pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    })
    const sent = []
    const decode = createFrameDecoder(false)
    child.stdin.on('data', chunk => { for (const m of decode(chunk)) sent.push(m) })
    const mux = createCodexMultiplexer({ child, close: () => { child.exitCode = 0; child.stdout.end() } })
    const h = mux.open()
    const tr = new SessionTransport(h.child, 'codex')
    h.child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: helloParams }) + '\n')
    child.stdout.write(JSON.stringify({ id: sent[0].id, result: {} }) + '\n')
    await tr.next()
    h.child.stdin.write(JSON.stringify({ id: 2, method: 'thread/start', params: { cwd } }) + '\n')
    const startReq = sent.find(m => m.method === 'thread/start')
    child.stdout.write(JSON.stringify({ id: startReq.id, result: { thread: { id: 'T1', cwd } } }) + '\n')
    await tr.next()

    const filler = { method: 'item/agentMessage/delta', params: { threadId: 'T1', p: 'a'.repeat(padLen - overhead + (extraByte ? 1 : 0)) } }
    child.stdout.write(packed.map(m => JSON.stringify(m) + '\n').join('') + JSON.stringify(filler) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    if (extraByte) assert.notEqual(h.child.exitCode, null, 'expected overflow at maxFrameBytes + 1')
    else assert.equal(h.child.exitCode, null, 'unexpected overflow at exact maxFrameBytes')
    await mux.close()
  }

  // Two-level childTurnOwners vs flat Map oracle across 100 random interleavings.
  for (let trial = 0; trial < 100; trial++) {
    const child = Object.assign(new EventEmitter(), {
      pid: 9, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    })
    const sent = []
    const decode = createFrameDecoder(false)
    child.stdin.on('data', chunk => { for (const m of decode(chunk)) sent.push(m) })
    const mux = createCodexMultiplexer({ child, close: () => { child.exitCode = 0; child.stdout.end() } })
    const clients = [0, 1].map(idx => {
      const h = mux.open()
      const received = []
      const iter = frames(h.child.stdout, false)
      void (async () => { for await (const m of iter) received.push(m) })()
      return { idx, h, received, write: m => h.child.stdin.write(JSON.stringify(m) + '\n') }
    })
    clients[0].write({ id: 1, method: 'initialize', params: helloParams })
    clients[1].write({ id: 1, method: 'initialize', params: helloParams })
    await new Promise(resolve => setImmediate(resolve))
    child.stdout.write(JSON.stringify({ id: sent[0].id, result: {} }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    for (const [idx, c] of clients.entries()) c.write({ id: 2, method: 'thread/start', params: { cwd } })
    await new Promise(resolve => setImmediate(resolve))
    const starts = sent.filter(m => m.method === 'thread/start')
    child.stdout.write(JSON.stringify({ id: starts[0].id, result: { thread: { id: 'R0', cwd } } }) + '\n')
    child.stdout.write(JSON.stringify({ id: starts[1].id, result: { thread: { id: 'R1', cwd } } }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    for (const c of clients) c.received.length = 0

    // Independent flat-map oracle for legacyChildLinks & childTurnOwners.
    const flat = new Map() // `${kid}\0${turn}` -> idx | 'CONFLICT'
    const legacy = new Map() // kid -> idx | 'CONFLICT'
    const kids = ['K0', 'K1', 'K2']
    const turns = ['ct0', 'ct1']
    let reqId = 100
    for (let step = 0; step < 30; step++) {
      const ownerIdx = randInt(rand, 0, 1)
      const rootId = ownerIdx === 0 ? 'R0' : 'R1'
      const kid = pick(rand, kids)
      const turn = pick(rand, turns)
      const op = rand()
      if (op < 0.25) {
        child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: rootId, item: { id: 's' + step, type: 'subAgentActivity', kind: 'started', agentThreadId: kid } } }) + '\n')
        await new Promise(resolve => setImmediate(resolve))
        const prevLegacy = legacy.get(kid)
        if (prevLegacy === undefined) legacy.set(kid, ownerIdx)
        else if (prevLegacy !== ownerIdx) legacy.set(kid, 'CONFLICT')
      } else if (op < 0.5) {
        child.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: kid, turn: { id: turn } } }) + '\n')
        await new Promise(resolve => setImmediate(resolve))
        const leg = legacy.get(kid)
        if (leg === 0 || leg === 1) {
          const key = kid + '\0' + turn
          const prev = flat.get(key)
          if (prev === undefined) flat.set(key, leg)
          else if (prev !== leg) flat.set(key, 'CONFLICT')
        }
      } else if (op < 0.72) {
        const id = ++reqId
        child.stdout.write(JSON.stringify({
          id, method: 'mcpServer/elicitation/request',
          params: { threadId: kid, turnId: null, serverName: 'demo', mode: 'form', message: 'q', requestedSchema: { type: 'object', properties: {} } },
        }) + '\n')
        await new Promise(resolve => setImmediate(resolve))
        // Compute expected owner from flat map + legacy map.
        const prefix = kid + '\0'
        let unique = null
        for (const [k, owner] of flat) {
          if (!k.startsWith(prefix) || owner === 'CONFLICT') continue
          if (unique !== null && unique !== owner) { unique = 'CONFLICT'; break }
          unique = owner
        }
        const leg = legacy.get(kid)
        const expectedOwner = (unique === 'CONFLICT' || leg === 'CONFLICT' || (unique !== null && leg !== undefined && unique !== leg))
          ? null
          : (unique ?? leg ?? null)
        const delivered = clients.filter(c => c.received.some(m => m.id === id)).map(c => c.idx)
        assert.deepEqual(delivered, expectedOwner === null ? [] : [expectedOwner], `trial ${trial} step ${step} kid=${kid}`)
      } else if (op < 0.86) {
        const id = ++reqId
        const sentBefore = sent.length
        clients[ownerIdx].write({ id, method: 'turn/interrupt', params: { threadId: kid, turnId: turn } })
        await new Promise(resolve => setImmediate(resolve))
        const expected = flat.get(kid + '\0' + turn)
        const forwarded = sent.slice(sentBefore).some(m => m.method === 'turn/interrupt' && m.params?.threadId === kid && m.params?.turnId === turn)
        assert.equal(forwarded, expected === ownerIdx, `trial ${trial} step ${step} interrupt kid=${kid} turn=${turn}`)
      } else {
        child.stdout.write(JSON.stringify({ method: 'thread/closed', params: { threadId: kid } }) + '\n')
        await new Promise(resolve => setImmediate(resolve))
        const leg = legacy.get(kid)
        if (leg === 0 || leg === 1) {
          legacy.delete(kid)
          const prefix = kid + '\0'
          for (const [k, owner] of [...flat]) {
            if (k.startsWith(prefix) && owner === leg) flat.delete(k)
          }
        }
      }
      for (const c of clients) c.received.length = 0
    }
    await mux.close()
  }
})
