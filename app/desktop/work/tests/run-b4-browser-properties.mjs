// Permanent fixed-seed property-based tests with independent oracles for batch 4 browser & JEV modules.
// Zero external dependencies and zero references to .ai/ scratch artifacts.
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { browserViewport } from '../algorithms/browser.ts'
import { browserTasks } from '../algorithms/browser-tasks.ts'
import { chooseAction } from '../algorithms/jev-choice.ts'
import { compressAccessibilityTree, computePageDiff, frameSignature } from '../algorithms/jev-compress.ts'
import {
  buildGoalCandidates,
  detectLoop,
  evaluateDecision,
  extractGoalInputs,
  matchInputValue,
  validateGoalRequest,
} from '../algorithms/jev-goal.ts'
import { actionSteps, safeActions, webAddress } from '../algorithms/jev-policy.ts'
import { browserPool, runBrowserTasks } from '../browser-scheduler.ts'
import { browserBroker, browserDispatcher } from '../browser.ts'

const Seed = 0x51a7b404
function makeRng(seed = Seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const int = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

// Independent Kahn topological-sort oracle for DAG verification.
function isAcyclicOracle(entries) {
  const byId = new Map(entries.map(e => [e.id, e.dependsOn]))
  const indeg = new Map(entries.map(e => [e.id, 0]))
  const children = new Map(entries.map(e => [e.id, []]))
  for (const e of entries) {
    for (const p of e.dependsOn) {
      if (!byId.has(p)) return false
      indeg.set(e.id, indeg.get(e.id) + 1)
      children.get(p).push(e.id)
    }
  }
  const q = []
  for (const [id, d] of indeg) if (d === 0) q.push(id)
  let visited = 0
  while (q.length) {
    const cur = q.shift()
    visited++
    for (const nxt of children.get(cur)) {
      const nextDeg = indeg.get(nxt) - 1
      indeg.set(nxt, nextDeg)
      if (nextDeg === 0) q.push(nxt)
    }
  }
  return visited === entries.length
}

test('property: browserViewport preserves orientation, area, integer bounds, and blocks prototype keys', () => {
  const rng = makeRng(Seed + 1)
  const limits = DESKTOP.work.browserControl
  const presetNames = Object.keys(limits.presets)
  assert.deepEqual(browserViewport({ mode: 'fill' }, limits), { mode: 'fill' })
  for (const proto of ['toString', '__proto__', 'constructor', 'valueOf', 'hasOwnProperty']) {
    assert.throws(() => browserViewport({ mode: 'preset', preset: proto }, limits), /Unknown viewport preset/)
  }
  for (let i = 0; i < 400; i++) {
    const preset = pick(rng, presetNames)
    const [w0, h0] = limits.presets[preset]
    const orientation = pick(rng, ['landscape', 'portrait', undefined])
    const res = browserViewport({ mode: 'preset', preset, orientation }, limits)
    assert.equal(res.mode, 'preset')
    assert.equal(res.width * res.height, w0 * h0)
    if (orientation === 'landscape') assert.ok(res.width >= res.height)
    if (orientation === 'portrait') assert.ok(res.height >= res.width)
    if (orientation === undefined) { assert.equal(res.width, w0); assert.equal(res.height, h0) }

    const w = int(rng, limits.minDimension - 60, limits.maxDimension + 60)
    const h = int(rng, limits.minDimension - 60, limits.maxDimension + 60)
    const valid = Number.isInteger(w) && Number.isInteger(h) &&
      w >= limits.minDimension && w <= limits.maxDimension &&
      h >= limits.minDimension && h <= limits.maxDimension &&
      w * h <= limits.maxArea
    if (valid) assert.deepEqual(browserViewport({ mode: 'freeform', width: w, height: h }, limits), { mode: 'freeform', width: w, height: h })
    else assert.throws(() => browserViewport({ mode: 'freeform', width: w, height: h }, limits), /Invalid viewport dimensions/)
  }
})

test('property: browserTasks matches Kahn DAG oracle, prevents caller mutation, and guards prototype IDs', () => {
  const rng = makeRng(Seed + 2)
  const ops = ['open', 'navigate', 'act', 'execute', 'snapshot', 'wait_for']
  // Prototype property names as task IDs must not collide via Map.
  const protoGraph = browserTasks([
    { id: '__proto__', operation: 'open', url: 'http://localhost:3000/a' },
    { id: 'constructor', operation: 'open', url: 'http://localhost:3000/b', dependsOn: ['__proto__'] },
  ], () => {})
  assert.equal(protoGraph.size, 2)
  assert.equal(protoGraph.get('constructor').dependsOn[0], '__proto__')

  for (let trial = 0; trial < 350; trial++) {
    const count = int(rng, 1, 8)
    const ids = Array.from({ length: count }, (_, i) => 't' + i)
    const tasks = ids.map((id, i) => {
      const op = pick(rng, ops)
      const isFresh = op === 'open' || (op === 'execute' && rng() < 0.6)
      const isEnvTarget = op === 'execute' && isFresh && rng() < 0.5
      const dependsOn = []
      for (const candidate of ids) {
        if (candidate !== id && rng() < (ids.indexOf(candidate) < i ? 0.35 : 0.08)) dependsOn.push(candidate)
      }
      if (isFresh) {
        return {
          id,
          operation: op,
          dependsOn,
          ...(isEnvTarget ? { target: { kind: 'environment-port', port: 3000 } } : { url: 'http://localhost:3000/' + id }),
        }
      }
      return { id, operation: op, tabId: 'tab-' + i, dependsOn }
    })
    const snapshots = tasks.map(t => ({ ...t }))
    const acyclic = isAcyclicOracle(tasks)
    if (acyclic) {
      const map = browserTasks(tasks, () => {})
      assert.equal(map.size, count)
      for (let i = 0; i < count; i++) {
        // Caller object must never be mutated.
        assert.equal(tasks[i].reuseExistingTab, snapshots[i].reuseExistingTab)
        if (tasks[i].operation === 'open' || (tasks[i].operation === 'execute' && !tasks[i].tabId)) {
          assert.equal(map.get(tasks[i].id).command.reuseExistingTab, false)
        }
      }
    } else {
      assert.throws(() => browserTasks(tasks, () => {}), /Invalid browser task dependency/)
    }
  }
  // Reject non-string deps, duplicate IDs, blank IDs, forbidden fields.
  for (const bad of [
    [],
    [{ id: ' ', operation: 'open', url: 'http://localhost:3000' }],
    [{ id: 'a', operation: 'open', url: 'http://localhost:3000' }, { id: 'a', operation: 'open', url: 'http://localhost:3000' }],
    [{ id: 'a', operation: 'open', url: 'http://localhost:3000', dependsOn: [123] }],
    [{ id: 'a', operation: 'open', url: 'http://localhost:3000', reuseExistingTab: true }],
    [{ id: 'a', operation: 'execute', url: 'http://localhost:3000', returnScreenshot: true }],
    [{ id: 'a', operation: 'act', tabId: 't1', action: 'upload' }],
    [{ id: 'a', operation: 'snapshot' }],
  ]) assert.throws(() => browserTasks(bad, () => {}))
})

test('property: webAddress, actionSteps, and safeActions maintain label uniqueness, order, and URL hygiene', () => {
  const rng = makeRng(Seed + 3)
  for (let i = 0; i < 200; i++) {
    const scheme = pick(rng, ['http', 'https', 'javascript', 'file', 'data', 'ftp'])
    const cred = rng() < 0.25 ? 'u:p@' : ''
    const port = pick(rng, ['', ':0', ':3000', ':443'])
    const raw = scheme === 'javascript' ? 'javascript:alert(1)'
      : scheme === 'data' ? 'data:text/html,hi'
        : scheme === 'file' ? 'file:///etc/hosts'
          : `${scheme}://${cred}example.test${port}/a/b#frag${i}`
    const parsed = webAddress(raw)
    const allowed = (scheme === 'http' || scheme === 'https') && !cred && port !== ':0'
    if (allowed) {
      assert.ok(parsed instanceof URL)
      assert.equal(parsed.hash, '')
    } else assert.equal(parsed, undefined)
  }

  // actionSteps bounds & validation
  assert.deepEqual(actionSteps(null), [])
  assert.deepEqual(actionSteps(undefined), [])
  assert.throws(() => actionSteps(Array.from({ length: 25 }, () => ({ action: 'click', target: 'x' }))))
  assert.throws(() => actionSteps([{ action: 'click', target: 'bad\0name' }]))
  assert.throws(() => actionSteps([{ action: 'back', target: 'ignored' }]))
  assert.equal(actionSteps(Array.from({ length: 24 }, (_, i) => ({ action: 'click', target: 'btn ' + i }))).length, 24)

  // safeActions unique labels (including names already ending with " #2") and document order
  const roles = ['button', 'link', 'tab', 'textbox', 'combobox', 'checkbox']
  for (let trial = 0; trial < 200; trial++) {
    const n = int(rng, 0, 35)
    const nodes = Array.from({ length: n }, (_, idx) => {
      const role = pick(rng, roles)
      const name = pick(rng, ['Open', 'Open #2', 'Open', 'Search', '', '  <Tag>  '])
      const href = role === 'link' ? pick(rng, ['http://localhost:3000/p' + idx, 'javascript:void(0)', 'https://other.test/x']) : undefined
      return {
        ref: rng() < 0.9 ? 'r-' + idx : undefined,
        role,
        name,
        ...(href ? { href } : {}),
        ...(role === 'textbox' ? { editable: true, value: rng() < 0.5 ? 'v' + idx : '' } : {}),
        ...(role === 'combobox' ? { selectable: true, options: ['A', 'B'] } : {}),
        ...(role === 'checkbox' ? { checkable: true, checked: rng() < 0.5 } : {}),
      }
    })
    const frame = { url: 'http://localhost:3000/home', nodes }
    for (const kind of ['clickable', 'editable', 'selectable', 'all']) {
      const actions = safeActions(frame, { kind })
      const labels = new Set()
      let lastIdx = -1
      for (const a of actions) {
        assert.equal(labels.has(a.label), false, 'duplicate label: ' + a.label)
        labels.add(a.label)
        const idx = Number(a.ref.slice(2))
        assert.ok(idx > lastIdx, 'document order broken')
        lastIdx = idx
        if (a.href) assert.ok(webAddress(a.href), 'unsafe href leaked')
      }
    }
    assert.deepEqual(safeActions({ url: 'file:///tmp/x', nodes }, { kind: 'all' }), [])
  }
})

test('property: chooseAction respects worker capacity, source order, overflow shrinking, and abort cleanup', async () => {
  const rng = makeRng(Seed + 4)
  const max = DESKTOP.work.browserControl.jev.maxOptions
  const defer = Object.freeze({ op: 'defer', label: 'DEFER' })
  for (let trial = 0; trial < 120; trial++) {
    const count = int(rng, 0, 52)
    const capacity = int(rng, 1, 5)
    const champion = count > 0 ? int(rng, 0, count - 1) : -1
    const choices = [
      ...Array.from({ length: count }, (_, i) => ({
        op: 'click',
        id: i,
        label: (i === champion ? 'WIN-' : 'OPT-') + i + (rng() < 0.12 ? 'X'.repeat(120) : ''),
      })),
      defer,
    ]
    const overflowLimit = rng() < 0.35 ? 260 : Infinity
    let inFlight = 0, peak = 0
    const seenFirstWave = []
    let firstWaveDone = false
    const worker = {
      capacity,
      async decide(_state, _question, labels) {
        peak = Math.max(peak, ++inFlight)
        assert.ok(labels.length >= 2 && labels.length <= max)
        assert.equal(labels.at(-1), defer.label)
        await Promise.resolve()
        inFlight--
        if (labels.join('').length > overflowLimit && labels.length > 2) {
          throw Object.assign(Error('overflow'), { code: 'JEV_INPUT' })
        }
        if (!firstWaveDone) seenFirstWave.push(...labels.slice(0, -1))
        if (seenFirstWave.length >= count) firstWaveDone = true
        const winIdx = labels.findIndex(l => l.startsWith('WIN-'))
        return {
          index: winIdx >= 0 ? winIdx : (labels.length > 2 ? 0 : labels.length - 1),
          ms: 1,
          probabilities: labels.map((_, i) => i === (winIdx >= 0 ? winIdx : 0) ? 0.9 : 0.1 / (labels.length - 1)),
        }
      },
    }
    const controller = new AbortController()
    const result = await chooseAction(worker, { state: 's', question: 'q', choices }, controller.signal)
    assert.ok(peak <= capacity, `peak ${peak} exceeded capacity ${capacity}`)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    if (count === 0) assert.equal(result.action, defer)
    else if (overflowLimit === Infinity) {
      assert.equal(result.action.id, champion)
      assert.deepEqual(seenFirstWave.slice(0, count), choices.slice(0, count).map(c => c.label))
    }
  }
})

test('property: compressAccessibilityTree, frameSignature, and computePageDiff preserve ordering, bounds, and injectivity', () => {
  const rng = makeRng(Seed + 5)
  const regions = ['modal', 'drawer', 'main', 'nav', 'sidebar', 'footer']
  const regionRank = Object.fromEntries(regions.map((r, i) => [r, i]))
  const roles = ['button', 'link', 'textbox', 'combobox', 'checkbox']
  const names = ['打开', '订单排障', 'Order Detail', 'Save', 'a|b:c\0d', 'Item']

  for (let trial = 0; trial < 200; trial++) {
    const hasModalFlag = rng() < 0.3
    const n = int(rng, 0, 80)
    const nodes = Array.from({ length: n }, (_, i) => {
      const region = rng() < 0.6 ? 'sidebar' : pick(rng, regions)
      return {
        ref: rng() < 0.95 ? 'p0-' + i : undefined,
        region,
        role: pick(rng, roles),
        name: pick(rng, names) + ' ' + i,
        ...(rng() < 0.5 ? { listKey: 'L0' } : {}),
        ...(rng() < 0.15 ? { editable: true, value: 'v' + i } : {}),
        ...(rng() < 0.15 ? { checkable: true, checked: rng() < 0.5 } : {}),
      }
    })
    const frame = {
      url: pick(rng, ['http://localhost:3000/a', 'http://localhost:3000/b', undefined, null, '']),
      title: pick(rng, ['Title', 'a|s3:b', undefined, '']),
      hasModal: hasModalFlag,
      text: 'body ' + trial,
      headings: [{ region: 'main', text: 'Head ' + trial }],
      nodes,
    }
    const maxControls = int(rng, 4, 24)
    const res = compressAccessibilityTree(frame, {
      goal: '进入 订单排障 Order Detail',
      doneWhen: '已打开',
      limits: { ...DESKTOP.work.browserControl.jev, maxCompressedControls: maxControls },
    })
    const expectedModal = hasModalFlag || nodes.some(x => (x.region || 'main') === 'modal')
    assert.equal(res.hasModal, expectedModal)
    assert.equal(res.stats.before, n)
    assert.equal(res.stats.after, res.nodes.length)
    assert.ok(res.nodes.length <= maxControls)
    const refNodes = nodes.filter(x => x.ref).length
    assert.ok(res.nodes.length <= refNodes)
    // Region priority monotonicity and within-region document index order.
    let prevRank = -1, prevIdx = -1
    for (const node of res.nodes) {
      const rank = regionRank[node.region] ?? 9
      const origIdx = Number(node.ref.slice(3))
      assert.ok(rank >= prevRank)
      if (rank === prevRank) assert.ok(origIdx > prevIdx)
      prevRank = rank
      prevIdx = origIdx
    }
    // Every folded summary must appear in compressedTree (even if region evicted by maxControls).
    for (const f of res.foldedSummaries) {
      assert.ok(res.compressedTree.includes(f.summary), 'missing folded summary: ' + f.summary)
    }
    // frameSignature invariant to ephemeral ref prefix rotation.
    const rotated = { ...frame, nodes: nodes.map((x, i) => x.ref ? { ...x, ref: 'rot-' + (i + 99) } : x) }
    assert.equal(frameSignature(frame), frameSignature(rotated))
    // Self-diff is always no visible change.
    assert.equal(computePageDiff(frame, frame), 'No visible page change')
    // Mutating modal flag or an existing field value must register a diff.
    if (nodes.length > 0 && nodes[0].name) {
      const mutated = { ...frame, nodes: nodes.map((x, i) => i === 0 ? { ...x, value: (x.value ?? '') + '!' } : x) }
      assert.notEqual(frameSignature(frame), frameSignature(mutated))
      assert.notEqual(computePageDiff(frame, mutated), 'No visible page change')
    }
  }
  // Delimiter injection cannot collide in frameSignature.
  assert.notEqual(
    frameSignature({ url: 'http://x/', title: 'a', nodes: [{ region: 'main', role: 'b', name: 'c|s1:d' }] }),
    frameSignature({ url: 'http://x/', title: 'a', nodes: [{ region: 'main', role: 'b', name: 'c' }, { region: 'main', role: 'd', name: '' }] }),
  )
})

test('property: jev-goal enforces password isolation, forward input match, modal focus, unique labels, and loop oracle', () => {
  const rng = makeRng(Seed + 6)
  // validateGoalRequest rejects malformed inputs cleanly.
  for (const bad of [
    null,
    { goal: 'ok\0bad', doneWhen: 'done' },
    { goal: 'ok', doneWhen: 'done', maxSteps: 0 },
    { goal: 'ok', doneWhen: 'done', timeoutMs: 100 },
    { goal: 'ok', doneWhen: 'done', returnScreenshot: 'true' },
    { goal: 'ok', doneWhen: 'done', inputs: { a: 'b\0c' } },
    { goal: 'ok', doneWhen: 'done', url: 'file:///etc/passwd' },
  ]) assert.throws(() => validateGoalRequest(bad))

  for (let trial = 0; trial < 200; trial++) {
    const secret = 'S3cr3t' + int(rng, 10000, 99999)
    const hasModal = rng() < 0.4
    const nodes = [
      { ref: 'u-1', role: 'textbox', name: '用户名', editable: true, region: 'main' },
      { ref: 'p-1', role: 'password', name: '密码', editable: true, sensitive: true, region: 'main' },
      { ref: 'w-1', role: 'textbox', name: 'word', editable: true, region: 'main' },
      { ref: 'b-1', role: 'button', name: '登录', clickable: true, region: 'main' },
      { ref: 'l-self', role: 'link', name: 'Self', href: 'http://localhost:3000/login', region: 'nav' },
      { ref: 'l-hash', role: 'link', name: 'Hash', href: 'http://localhost:3000/login#/help', region: 'nav' },
      ...(hasModal ? [{ ref: 'm-1', role: 'button', name: '确认关闭提示', region: 'modal' }] : []),
    ]
    const frame = { url: 'http://localhost:3000/login', nodes, hasModal }
    const compressed = { nodes, hasModal, foldedSummaries: [], stats: { before: nodes.length, after: nodes.length, foldedCount: 0 } }
    const extracted = extractGoalInputs(`用 alice/${secret} 登录`, { keyword: 'hello' })
    assert.equal(matchInputValue({ role: 'textbox', name: 'word' }, extracted), '')
    assert.equal(matchInputValue({ role: 'textbox', name: 'key' }, extracted), '')
    const cands = buildGoalCandidates(compressed, frame, { goal: `用 alice/${secret} 登录`, doneWhen: '已登录', extractedInputs: extracted })
    const seen = new Set()
    for (const c of cands) {
      assert.equal(seen.has(c.label), false)
      seen.add(c.label)
      assert.equal(c.label.includes(secret), false, 'password leaked into label: ' + c.label)
    }
    assert.equal(cands.at(-1).op, 'defer')
    if (hasModal) {
      for (const c of cands) if ('ref' in c) assert.equal(c.region, 'modal')
    } else {
      assert.equal(cands.some(c => c.ref === 'l-self'), false)
      assert.equal(cands.some(c => c.ref === 'l-hash'), true)
      // Defer login submit while login inputs are unfilled.
      assert.equal(cands.filter(c => c.op === 'type').length, 1)
      assert.equal(cands.some(c => c.op === 'click' && c.name === '登录'), false)
    }
  }

  // evaluateDecision boundary properties
  assert.equal(evaluateDecision({ action: null }).status, 'needs_agent')
  assert.equal(evaluateDecision({ action: { op: 'done' } }).terminal, true)
  assert.equal(evaluateDecision({ action: { op: 'click' }, confidence: 0.24, deferProb: 0 }).status, 'stuck')
  assert.equal(evaluateDecision({ action: { op: 'click' }, confidence: 0.5, deferProb: 0.48 }).status, 'stuck')
  assert.equal(evaluateDecision({ action: { op: 'click' }, confidence: 0.5, deferProb: 0.45 }).ok, true)

  // detectLoop oracle comparison across random traces
  for (let trial = 0; trial < 200; trial++) {
    const repeatLimit = int(rng, 1, 4)
    const len = int(rng, 0, 10)
    const trace = Array.from({ length: len }, (_, i) => ({
      step: i + 1,
      action: pick(rng, ['click', 'scroll']),
      target: pick(rng, ['A', 'B']),
      region: pick(rng, ['main', 'sidebar']),
      pageChanged: rng() < 0.25,
    }))
    const tail = trace.slice(-repeatLimit)
    const sameNoChange = len >= repeatLimit && tail.every(s => s.pageChanged === false) &&
      tail.every(s => `${s.action}|${s.target}|${s.region}` === `${tail[0].action}|${tail[0].target}|${tail[0].region}`)
    const anyNoChange = len >= repeatLimit + 1 && trace.slice(-(repeatLimit + 1)).every(s => s.pageChanged === false)
    assert.equal(detectLoop(trace, repeatLimit).looped, sameNoChange || anyNoChange)
  }
})

test('property: browserPool enforces concurrency cap, tab mutual exclusion, nested map without deadlock, and abort isolation', async () => {
  const rng = makeRng(Seed + 7)
  for (let trial = 0; trial < 40; trial++) {
    const maxPar = int(rng, 1, 3)
    const pool = browserPool(() => maxPar)
    const tabOwners = new Set()
    let active = 0
    let peak = 0
    const count = int(rng, 4, 12)
    const jobs = []
    for (let i = 0; i < count; i++) {
      const key = 'tab-' + int(rng, 0, 2)
      const controller = new AbortController()
      const shouldAbort = rng() < 0.2
      const shouldFork = rng() < 0.35
      if (shouldAbort) queueMicrotask(() => controller.abort())
      const p = pool.schedule(key, controller.signal, async lane => {
        assert.equal(tabOwners.has(key), false, 'concurrent access to same tab ' + key)
        tabOwners.add(key)
        active++
        peak = Math.max(peak, active)
        assert.ok(active <= maxPar, `active ${active} > limit ${maxPar}`)
        try {
          if (shouldFork) {
            active--
            try {
              const vals = await lane.map([1, 2], async x => {
                await Promise.resolve()
                return x * 2
              })
              assert.deepEqual(vals, [2, 4])
            } finally {
              active++
            }
          } else {
            await Promise.resolve()
          }
          return i
        } finally {
          active--
          tabOwners.delete(key)
        }
      })
      jobs.push(shouldAbort ? p.then(v => ({ ok: true, v }), err => ({ ok: false, err })) : p.then(v => ({ ok: true, v })))
    }
    const settled = await Promise.all(jobs)
    assert.ok(peak <= maxPar)
    assert.equal(tabOwners.size, 0)
    assert.equal(active, 0)
    assert.ok(settled.some(s => s.ok || s.err?.name === 'AbortError'))
  }

  // runBrowserTasks propagates blocked status transitively without affecting independent tasks.
  const out = await runBrowserTasks([
    { id: 'root', operation: 'open', url: 'http://localhost:3000/r' },
    { id: 'child', operation: 'open', url: 'http://localhost:3000/c', dependsOn: ['root'] },
    { id: 'grand', operation: 'open', url: 'http://localhost:3000/g', dependsOn: ['child'] },
    { id: 'indep', operation: 'open', url: 'http://localhost:3000/i' },
  ], () => {}, async (cmd, onStart) => {
    onStart()
    if (cmd.url.endsWith('/r')) throw Error('User has control')
    return { tabId: cmd.url }
  }, new AbortController().signal)
  assert.deepEqual(out.results.map(r => [r.id, r.status]), [
    ['root', 'needs_user'],
    ['child', 'blocked'],
    ['grand', 'blocked'],
    ['indep', 'completed'],
  ])
})

test('property: browserBroker framing and browserDispatcher tab/URL/polling invariants hold', async () => {
  const rng = makeRng(Seed + 8)
  const sent = []
  const broker = browserBroker(msg => sent.push(msg))
  // Random chunk fragmentation across base64 payload.
  const payload = { tabId: 't-1', text: '大肥鱼 '.repeat(40), slot: 7 }
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64')
  const reqPromise = broker.request({ threadId: 'th', turnId: 'tu' }, { operation: 'snapshot' }, new AbortController().signal)
  const id = sent.at(-1).id
  let pos = 0
  while (pos < b64.length) {
    const step = int(rng, 1, 17)
    const part = b64.slice(pos, pos + step)
    pos += step
    broker.receive({ id, data: part, more: pos < b64.length })
  }
  broker.receive({ id: 'unknown', data: 'AAAA', more: false })
  assert.deepEqual(await reqPromise, payload)

  // Oversize rejection.
  const bigReq = broker.request({ threadId: 'th', turnId: 'tu' }, { operation: 'snapshot' }, new AbortController().signal)
  broker.receive({ id: sent.at(-1).id, data: 'A'.repeat(DESKTOP.work.maxImageBytes * 2 + 1), more: false })
  await assert.rejects(bigReq, /too large/)

  // Dispatcher URL normalization, slot stripping, retry/status polling, and stale tab pruning.
  const seen = []
  let pollStep = 0
  const dispatch = browserDispatcher({
    async request(_, cmd) {
      seen.push(cmd)
      if (cmd.operation === 'open' && pollStep === 0) { pollStep++; return { tabId: 'a', pending: true, retry: true } }
      if (cmd.operation === 'open' && pollStep === 1) { pollStep++; return { tabId: 'a', pending: true } }
      if (cmd.operation === 'status' && cmd.poll) return { tabId: 'a', url: 'http://localhost:3000/', slot: 9 }
      if (cmd.operation === 'status') return { tabId: 'b', tabs: [{ tabId: 'b' }] }
      return { tabId: 'a', slot: 3 }
    },
  }, { threadId: 'th', turnId: 'tu' }, new AbortController().signal)

  const opened = await dispatch({ operation: 'open', url: 'localhost:3000' })
  assert.equal(opened.slot, undefined)
  assert.equal(seen[0].url, 'http://localhost:3000/')
  assert.equal(seen[1].operation, 'open')
  assert.equal(seen[2].operation, 'status')
  assert.equal(seen[2].poll, true)
  const st = await dispatch({ operation: 'status' })
  assert.equal(st.tabId, 'b')
  await assert.rejects(dispatch({ operation: 'open', url: 'https://example.org', research: [] }), /research/)
  await assert.rejects(dispatch({ operation: 'open', url: 'file:///etc/passwd' }), /Invalid URL/)
})
