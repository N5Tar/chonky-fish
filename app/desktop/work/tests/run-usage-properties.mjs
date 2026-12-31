import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { inspectPrivateDirectory } from '../../../shared/platform/private-fs.ts'
import { validPrices } from '../algorithms/usage-settings.ts'
import { antigravityRateModel, combineDatabases, readMetadata } from '../usage/algorithms/antigravity.ts'
import { initialCodexScanState, parseCodexLine } from '../usage/algorithms/codex.ts'
import { cursorEvents } from '../usage/algorithms/cursor.ts'
import { GROK_COST_USD_TICKS_PER_DOLLAR, parseGrokLine } from '../usage/algorithms/grok.ts'
import { deepseekRecord, summarize, usageStart } from '../usage/algorithms/history.ts'
import { agyLimits, codexLimits, cursorLimits, grokLimits, prepaid, usedPercent } from '../usage/algorithms/limits.ts'
import { cacheSavingsUsd, createOverrideRateTable, createUsagePricer, isUnlistedModel, lookupRate, parseRateTable, priceUsage } from '../usage/algorithms/pricing.ts'
import { usageCache } from '../usage/cache.ts'
import { readLimits } from '../usage/limits.ts'
import { resetHistory, scan } from '../usage/reader.ts'
import { usageService } from '../usage/service.ts'

const SEED = 0x20261231
function makeRng(seed) {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    const t = Math.imul(s ^ (s >>> 15), 1 | s)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)]
const randInt = (r, max) => Math.floor(r() * max)
const approx = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fish-usage-props-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function encodeVarint(n) {
  let v = BigInt(n)
  const out = []
  while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n }
  out.push(Number(v))
  return out
}
const fVarint = (num, val) => [...encodeVarint((num << 3) | 0), ...encodeVarint(val)]
const fBytes = (num, buf) => [...encodeVarint((num << 3) | 2), ...encodeVarint(buf.length), ...buf]
const fStr = (num, s) => fBytes(num, Buffer.from(s, 'utf8'))
const mkTs = (sec, nanos = 0) => Buffer.from([...fVarint(1, sec), ...fVarint(2, nanos)])
const mkUsage = (id, inp, out, cache, reqId, altId, write = 0, reason = 0) => Buffer.from([
  ...fVarint(1, id), ...fVarint(2, inp), ...fVarint(3, out), ...fVarint(4, write),
  ...fVarint(5, cache), ...fVarint(9, reason),
  ...(reqId ? fStr(11, reqId) : []), ...(altId ? fStr(12, altId) : []),
])

test('validPrices enforces schema, bounds, and key length across generated inputs', () => {
  const ok = { inputCostPerMillionTokens: 0, outputCostPerMillionTokens: 1e9, cacheReadCostPerMillionTokens: 0.25, cacheWriteCostPerMillionTokens: 5 }
  assert.equal(validPrices({}, 10), true)
  assert.equal(validPrices({ ['a'.repeat(10)]: ok }, 10), true)
  assert.equal(validPrices({ ['a'.repeat(11)]: ok }, 10), false)
  for (const bad of [null, undefined, [], 'x', 42, { m: null }, { m: [] }, { m: { ...ok, inputCostPerMillionTokens: -0.01 } },
    { m: { ...ok, outputCostPerMillionTokens: 1e9 + 1 } }, { m: { ...ok, cacheReadCostPerMillionTokens: NaN } },
    { m: { ...ok, cacheWriteCostPerMillionTokens: Infinity } }, { m: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } }]) {
    assert.equal(validPrices(bad, 10), false)
  }
})

test('pricing aliases, unpriceable models, tiers, overrides, and createUsagePricer match oracle', () => {
  const table = parseRateTable({
    'anthropic/claude-test': {
      input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 3e-7,
      cache_creation_input_token_cost: 3.75e-6, cache_creation_input_token_cost_above_1hr: 6e-6,
      input_cost_per_token_priority: 6e-6, output_cost_per_token_priority: 30e-6,
      input_cost_per_token_above_200k_tokens: 6e-6, output_cost_per_token_above_200k_tokens: 22.5e-6,
    },
    'other/claude-test': { input_cost_per_token: 99e-6, output_cost_per_token: 99e-6 },
    'vendor-a/dup': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    'vendor-b/dup': { input_cost_per_token: 3e-6, output_cost_per_token: 4e-6 },
    'vendor-c/dup': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    'fast-mult': { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, input_cost_per_token_priority: 99e-6, provider_specific_entry: { fast: 1.5 } },
    'anthropic/opus': { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    'bad': { input_cost_per_token: NaN, output_cost_per_token: 1 },
  })
  assert.equal(lookupRate(table, 'claude-test')?.inputCostPerToken, 3e-6)
  assert.equal(lookupRate(table, 'CLAUDE-TEST[1m]')?.inputCostPerToken, 3e-6)
  assert.equal(lookupRate(table, 'dup'), null)
  assert.equal(lookupRate(table, 'fast-mult')?.fast?.inputCostPerToken, 3e-6)
  assert.equal(lookupRate(table, 'anthropic/opus'), null)
  assert.equal(lookupRate(table, 'bad'), null)
  assert.equal(isUnlistedModel(table, 'anthropic/opus'), false)
  assert.equal(isUnlistedModel(table, 'unknown-model'), true)

  const overrides = createOverrideRateTable({
    'custom-m': { inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 20, cacheReadCostPerMillionTokens: 1, cacheWriteCostPerMillionTokens: 12.5 },
  })
  const pricer = createUsagePricer(table, overrides)
  const r = makeRng(SEED)
  for (let i = 0; i < 200; i++) {
    const cacheCreationTokens = randInt(r, 500)
    const record = {
      sessionId: 's', timestampMs: 1800000000000, speed: pick(r, ['standard', 'fast', 'ultrafast']),
      model: pick(r, ['claude-test', 'fast-mult', 'custom-m', 'missing-m', 'anthropic/opus']),
      reportedCostUsd: pick(r, [null, 0, 0.25, NaN]),
      cacheCreation1hTokens: pick(r, [undefined, randInt(r, 800)]),
      dedupeKey: null,
      totals: {
        uncachedInputTokens: pick(r, [0, randInt(r, 250000)]),
        cachedInputTokens: pick(r, [0, randInt(r, 10000)]),
        cacheCreationTokens, outputTokens: pick(r, [0, randInt(r, 5000)]), reasoningTokens: randInt(r, 100),
      },
    }
    const expected = priceUsage(table, record, overrides)
    const expectedSavings = cacheSavingsUsd(table, record, overrides)
    if (expected.categoryCostUsd) {
      const catSum = expected.categoryCostUsd.input + expected.categoryCostUsd.cacheRead + expected.categoryCostUsd.cacheWrite + expected.categoryCostUsd.output
      assert.ok(approx(catSum, expected.costUsd, 1e-9), `category sum mismatch trial=${i}`)
    }
    const acc = { unpriced: 0, reported: 0, cost: 0, savings: 0, inputCost: 0, readCost: 0, writeCost: 0, outputCost: 0, premium: 0 }
    pricer(record, acc)
    assert.equal(acc.unpriced, expected.costSource === 'unpriced' ? 1 : 0)
    assert.equal(acc.reported, expected.costSource === 'providerReported' ? 1 : 0)
    assert.ok(approx(acc.cost, expected.costUsd))
    assert.ok(approx(acc.savings, expectedSavings))
    assert.ok(approx(acc.premium, expected.speedPremiumUsd))
    assert.ok(approx(acc.inputCost, expected.categoryCostUsd?.input ?? 0))
    assert.ok(approx(acc.readCost, expected.categoryCostUsd?.cacheRead ?? 0))
    assert.ok(approx(acc.writeCost, expected.categoryCostUsd?.cacheWrite ?? 0))
    assert.ok(approx(acc.outputCost, expected.categoryCostUsd?.output ?? 0))
  }
  const zeroList = priceUsage(table, {
    sessionId: 's', timestampMs: 1, model: 'claude-test', speed: 'standard', reportedCostUsd: 0.5, dedupeKey: null,
    totals: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
  })
  assert.deepEqual(zeroList, { costUsd: 0.5, costSource: 'providerReported', categoryCostUsd: null, speedPremiumUsd: 0 })
})

test('summarize matches independent naive oracle across seeded datasets and DST/half-hour timezones', () => {
  assert.deepEqual(deepseekRecord('null', 's1'), [])
  assert.deepEqual(deepseekRecord(JSON.stringify({ type: 'assistant/message', time: 100, seq: 7, data: { message: { source: { model: 'm' } }, usage: { inputTokens: 1, outputTokens: 2 } } }), 's1').map(r => r.dedupeKey), ['s1:7'])
  assert.deepEqual(deepseekRecord(JSON.stringify({ type: 'assistant/message', time: 100, seq: 7, data: { message: { id: 'mid', source: { model: 'm' } }, usage: { inputTokens: 1, outputTokens: 2 } } }), 's1').map(r => r.dedupeKey), ['mid'])

  function naiveSummarize(sources, { days, now, prices }, rates) {
    const since = usageStart(now, days), overrides = createOverrideRateTable(prices)
    const rows = new Map(), sessions = new Map(), seen = new Set(), models = new Map()
    for (const { id, driver, records } of sources) {
      for (const record of records) {
        const { timestampMs, totals: t, sessionId, dedupeKey } = record
        if (!Number.isFinite(timestampMs) || timestampMs < since || timestampMs > now) continue
        if (!['uncachedInputTokens', 'cachedInputTokens', 'cacheCreationTokens', 'outputTokens', 'reasoningTokens'].every(k => Number.isSafeInteger(t[k]) && t[k] >= 0)) continue
        if (!Object.values(t).every(n => Number.isSafeInteger(n) && n >= 0)) continue
        if (dedupeKey) { const dk = driver + ':' + dedupeKey; if (seen.has(dk)) continue; seen.add(dk) }
        const model = typeof record.model === 'string' && /^[\w. /:@+-]{1,160}$/.test(record.model) ? record.model : '未知模型'
        const d = new Date(timestampMs); d.setMinutes(0, 0, 0); if (days !== 1) d.setHours(0)
        const key = JSON.stringify([id, model, +d])
        if (!rows.has(key)) rows.set(key, { id, model, time: +d, sessions: new Set(), requests: 0, unpriced: 0, reported: 0, input: 0, cached: 0, writes: 0, output: 0, reasoning: 0, total: 0, cost: 0, savings: 0, inputCost: 0, readCost: 0, writeCost: 0, outputCost: 0, premium: 0 })
        const row = rows.get(key), sk = driver + ':' + sessionId
        if (!sessions.has(sk)) sessions.set(sk, sessions.size)
        row.sessions.add(sessions.get(sk))
        if (!models.has(model)) {
          const r = lookupRate(rates, record.rateModel || model)
          models.set(model, r ? [r.inputCostPerToken, r.cacheReadCostPerToken, r.cacheCreationCostPerToken, r.outputCostPerToken].map(n => +(n * 1e6).toFixed(7)) : null)
        }
        row.requests++; row.input += t.uncachedInputTokens; row.cached += t.cachedInputTokens
        row.writes += t.cacheCreationTokens; row.output += t.outputTokens; row.reasoning += t.reasoningTokens
        row.total += t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens
        const p = priceUsage(rates, record, overrides)
        if (p.costSource === 'unpriced') row.unpriced++
        if (p.costSource === 'providerReported') row.reported++
        row.cost += p.costUsd; row.premium += p.speedPremiumUsd; row.savings += cacheSavingsUsd(rates, record, overrides)
        if (p.categoryCostUsd) {
          row.inputCost += p.categoryCostUsd.input; row.readCost += p.categoryCostUsd.cacheRead
          row.writeCost += p.categoryCostUsd.cacheWrite; row.outputCost += p.categoryCostUsd.output
        }
      }
    }
    return { rows: [...rows.values()].map(row => ({ ...row, sessions: [...row.sessions] })), prices: Object.fromEntries(models), since, now }
  }

  const rates = parseRateTable({
    'm-a': { input_cost_per_token: 2e-6, cache_read_input_token_cost: 2e-7, output_cost_per_token: 8e-6, input_cost_per_token_priority: 4e-6 },
    'm-b': { input_cost_per_token: 5e-7, output_cost_per_token: 1e-6 },
  })
  const r = makeRng(SEED + 1)
  for (let trial = 0; trial < 80; trial++) {
    const days = pick(r, [1, 7, 30, 90]), now = 1793520000000 + randInt(r, 86400000)
    const since = usageStart(now, days)
    const sources = ['codex', 'dsh', 'grok'].map(driver => ({
      id: driver, driver,
      records: Array.from({ length: 40 }, () => ({
        sessionId: 'secret-' + randInt(r, 5),
        timestampMs: pick(r, [since - 1, now + 1, since + randInt(r, now - since + 1)]),
        model: pick(r, ['m-a', 'm-b', 'bad\nmodel', ' m-a ', '__proto__', 'unpriced']),
        speed: pick(r, ['standard', 'fast']), reportedCostUsd: pick(r, [null, 0.1, 0]),
        dedupeKey: pick(r, [null, '', 'dup-' + randInt(r, 12)]),
        totals: {
          uncachedInputTokens: randInt(r, 200), cachedInputTokens: randInt(r, 100),
          cacheCreationTokens: randInt(r, 50), outputTokens: randInt(r, 150), reasoningTokens: randInt(r, 50),
          ...(r() < 0.05 ? { extraInvalid: -1 } : {}),
        },
      })),
    }))
    const prices = r() < 0.5 ? {} : { 'm-a': { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 9, cacheReadCostPerMillionTokens: 0.3, cacheWriteCostPerMillionTokens: 3 } }
    const got = summarize(sources, { days, now, prices }, rates)
    const exp = naiveSummarize(sources, { days, now, prices }, rates)
    assert.equal(JSON.stringify(got).includes('secret-'), false)
    assert.equal(JSON.stringify(got).includes('dup-'), false)
    assert.equal(got.rows.length, exp.rows.length)
    assert.deepEqual(got.prices, exp.prices)
    for (let i = 0; i < got.rows.length; i++) {
      const a = got.rows[i], b = exp.rows[i]
      assert.deepEqual([a.id, a.model, a.time, a.sessions, a.requests, a.unpriced, a.reported, a.input, a.cached, a.writes, a.output, a.reasoning, a.total],
        [b.id, b.model, b.time, b.sessions, b.requests, b.unpriced, b.reported, b.input, b.cached, b.writes, b.output, b.reasoning, b.total])
      for (const k of ['cost', 'savings', 'inputCost', 'readCost', 'writeCost', 'outputCost', 'premium']) assert.ok(approx(a[k], b[k]), `${k} mismatch`)
    }
  }

  // Verify DST spring-forward, fall-back, +05:30 and +12:45/+13:45 in isolated child processes.
  const historyUrl = pathToFileURL(new URL('../usage/algorithms/history.ts', import.meta.url).pathname).href
  const probe = `
    import assert from 'node:assert/strict';
    import { summarize, usageStart } from ${JSON.stringify(historyUrl)};
    const nows = [Date.parse('2026-03-08T10:30:00Z'), Date.parse('2026-11-01T08:30:00Z')];
    for (const now of nows) for (const days of [1, 7]) {
      const since = usageStart(now, days), recs = [];
      for (let m = -24 * 60; m <= 0; m += 15) {
        const ts = now + m * 60000;
        recs.push({ sessionId: 's', timestampMs: ts, model: 'm', speed: 'standard', reportedCostUsd: null, dedupeKey: null,
          totals: { uncachedInputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 } });
      }
      const res = summarize([{ id: 'p', driver: 'codex', records: recs }], { days, now, prices: {} }, new Map());
      const oracle = new Map();
      for (const r of recs) { if (r.timestampMs < since || r.timestampMs > now) continue; const d = new Date(r.timestampMs); d.setMinutes(0, 0, 0); if (days !== 1) d.setHours(0); oracle.set(+d, (oracle.get(+d) ?? 0) + 1); }
      assert.deepEqual(res.rows.map(r => [r.time, r.requests]), [...oracle.entries()]);
    }
  `
  for (const tz of ['UTC', 'America/New_York', 'Asia/Kolkata', 'Pacific/Chatham']) {
    execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env: { ...process.env, TZ: tz } })
  }
})

test('codex state machine preserves accounting invariants across restarts, forks, bridging, and replays', () => {
  const mk = (type, ts, payload) => JSON.stringify({ type, timestamp: ts, payload })
  const t0 = Date.parse('2026-12-01T00:00:00.000Z')
  const iso = dt => new Date(t0 + dt).toISOString()

  // Fork copy suppression (<1000ms gap) then resume (>=1000ms gap).
  let s = initialCodexScanState()
  assert.deepEqual(parseCodexLine(mk('session_meta', iso(0), { id: 'child', model_provider: 'openai', forked_from_id: 'parent' }), s), [])
  assert.deepEqual(parseCodexLine(mk('turn_context', iso(0), { model: 'gpt-5', turn_id: 't1' }), s), [])
  const u1 = { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 10, output_tokens: 50, reasoning_output_tokens: 20, total_tokens: 150 }
  assert.deepEqual(parseCodexLine(mk('event_msg', iso(500), { type: 'token_count', info: { last_token_usage: u1, total_token_usage: u1 } }), s), [])
  const u2 = { input_tokens: 60, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 80 }
  const sum12 = { input_tokens: 160, cached_input_tokens: 60, cache_write_input_tokens: 10, output_tokens: 70, reasoning_output_tokens: 25, total_tokens: 230 }
  const after = parseCodexLine(mk('event_msg', iso(1500), { type: 'token_count', info: { last_token_usage: u2, total_token_usage: sum12 } }), s)
  assert.equal(after.length, 1)
  assert.equal(after[0].unresolvedServiceTierTurnId, 't1')
  assert.deepEqual(after[0].totals, { uncachedInputTokens: 40, cachedInputTokens: 20, cacheCreationTokens: 0, outputTokens: 20, reasoningTokens: 5 })

  // Unreported request bridging + request ledger deduplication + numeric timestamp ignored.
  s = initialCodexScanState()
  parseCodexLine(mk('session_meta', iso(0), { id: 'sid', model_provider: 'openai' }), s)
  parseCodexLine(mk('turn_context', iso(0), { model: 'gpt-5', turn_id: 'turn' }), s)
  parseCodexLine(mk('event_msg', iso(0), { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } }), s)
  assert.deepEqual(parseCodexLine(mk('event_msg', 123, { type: 'token_count', info: { last_token_usage: u1 } }), s), [])
  assert.equal(parseCodexLine(mk('event_msg', iso(10), { type: 'token_count', info: { last_token_usage: u1, total_token_usage: u1 } }), s).length, 1)
  assert.deepEqual(parseCodexLine(mk('event_msg', iso(10), { type: 'token_count', info: { last_token_usage: u1, total_token_usage: u1 } }), s), [])
  assert.deepEqual(parseCodexLine(mk('token_usage_record', iso(20), { usage: u2 }), s), [])
  const bridged = parseCodexLine(mk('event_msg', iso(30), { type: 'token_count', info: { last_token_usage: u2, total_token_usage: sum12 } }), s)
  assert.equal(bridged.length, 1)
  assert.equal(bridged[0].speed, 'fast')
  assert.equal(bridged[0].unresolvedServiceTierTurnId, undefined)
  const ledger = parseCodexLine(mk('token_usage_record', iso(40), { response_id: 'r1', usage: u1 }), s)
  assert.equal(ledger[0].dedupeKey, JSON.stringify(['codex', 'sid', 'r1']))
  assert.deepEqual(parseCodexLine(mk('event_msg', iso(50), { type: 'token_count', info: { last_token_usage: u2, total_token_usage: sum12 } }), s), [])
})

test('grok cost allocation, timestamp boundary, and negative-tick quirk match contract', () => {
  const mk = (timestamp, update, meta) => JSON.stringify({ timestamp, params: { sessionId: 'gs', ...(meta && { _meta: meta }), update } })
  const boundarySec = parseGrokLine(mk(1e12, { sessionUpdate: 'turn_completed', prompt_id: 'p1', usage: { inputTokens: 10, outputTokens: 5 } }))
  const boundaryMs = parseGrokLine(mk(1e12 + 1, { sessionUpdate: 'turn_completed', prompt_id: 'p1', usage: { inputTokens: 10, outputTokens: 5 } }))
  assert.equal(boundarySec[0].timestampMs, 1e15)
  assert.equal(boundaryMs[0].timestampMs, 1e12 + 1)
  assert.equal(parseGrokLine(mk(10, { sessionUpdate: 'turn_completed', usage: { inputTokens: 10, outputTokens: 5 } }))[0].dedupeKey, null)

  // Multi-model allocation: ticked cost subtracted before splitting remainder across unticked entries.
  const multi = parseGrokLine(mk(1790000000, {
    sessionUpdate: 'turn_completed', prompt_id: 'p2',
    usage: {
      inputTokens: 100, outputTokens: 0, costUsdTicks: 10 * GROK_COST_USD_TICKS_PER_DOLLAR,
      modelUsage: {
        a: { inputTokens: 20, outputTokens: 0, costUsdTicks: 4 * GROK_COST_USD_TICKS_PER_DOLLAR },
        b: { inputTokens: 20, outputTokens: 0 },
        c: { inputTokens: 60, outputTokens: 0 },
      },
    },
  }))
  assert.deepEqual(multi.map(r => [r.model, r.reportedCostUsd]), [['a', 4], ['b', 1.5], ['c', 4.5]])

  // Pin documented upstream quirk: negative costUsdTicks yields null costUsd yet is excluded from untickedTokenDenominator,
  // so both 'bad' and 'good' receive remainingCostUsd * (50 / 50) = 10 each (total 20 > top-level 10).
  const neg = parseGrokLine(mk(1790000000, {
    sessionUpdate: 'turn_completed', prompt_id: 'p3',
    usage: {
      inputTokens: 100, outputTokens: 0, costUsdTicks: 10 * GROK_COST_USD_TICKS_PER_DOLLAR,
      modelUsage: {
        bad: { inputTokens: 50, outputTokens: 0, costUsdTicks: -5 },
        good: { inputTokens: 50, outputTokens: 0 },
      },
    },
  }))
  assert.deepEqual(neg.map(r => [r.model, r.reportedCostUsd]), [['bad', 10], ['good', 10]])
})

test('cursorEvents deduplicates only proven boundary overlaps and preserves in-page duplicates', () => {
  const r = makeRng(SEED + 2), now = 1800000000000
  for (let trial = 0; trial < 50; trial++) {
    const total = 10 + randInt(r, 30)
    const canonical = Array.from({ length: total }, (_, i) => ({
      timestamp: String(now - i * 1000),
      model: pick(r, ['cursor-gpt-5-high-fast', 'grok-4-thinking-low']),
      conversationId: 'c-' + (i % 4),
      tokenUsage: { inputTokens: 10 + (i % 3), cacheReadTokens: 5, cacheWriteTokens: 1, outputTokens: 4, totalCents: 3 },
    }))
    const pages = []
    let pos = 0
    while (pos < canonical.length) {
      const size = 4 + randInt(r, 6)
      pages.push(canonical.slice(pos, pos + size))
      pos += size - (pos + size < canonical.length ? randInt(r, 3) : 0)
    }
    const rows = cursorEvents(pages, canonical.length, 'sc', 0, now)
    assert.equal(rows.length, canonical.length)
    assert.deepEqual(rows.map(x => x.rateModel), canonical.map(x => x.model.startsWith('grok-') ? 'xai/grok-4' : 'gpt-5'))
  }
  const ev = { timestamp: String(now), model: 'gpt-5', tokenUsage: { inputTokens: 1, outputTokens: 1 } }
  assert.throws(() => cursorEvents([[ev]], 2, 's', 0, now))
  assert.throws(() => cursorEvents([[ev], [{ ...ev, model: 'other' }]], 1, 's', 0, now))
  assert.throws(() => cursorEvents([[{ ...ev, timestamp: 'not-a-num' }]], 1, 's', 0, now))
  assert.equal(cursorEvents([[{ timestamp: String(now - 5000), tokenUsage: {} }]], 1, 's', now - 1000, now).length, 0)
})

test('antigravity decodes multi-byte/overflow varints, merges databases deterministically, and poisons conflicts', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE trajectory_metadata_blob(data BLOB)')
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES(?)').run(Buffer.from(fBytes(2, mkTs(1790000000))))
  const hugeId = (1n << 60n) + 7n
  const gen = Buffer.from(fBytes(1, Buffer.from([
    ...fVarint(3, 1018), ...fStr(19, 'Gemini 3 Flash Preview'),
    ...fBytes(4, Buffer.from([...mkUsage(1018, 100, 50, 20, 'req-1', 'alt-1', 5, 10), ...fVarint(99, hugeId)])),
    ...fBytes(9, Buffer.from(fBytes(4, mkTs(1790000100)))),
  ])))
  const step = Buffer.from([
    ...fBytes(1, mkTs(1790000050)),
    ...fBytes(9, mkUsage(1018, 120, 40, 25, 'req-1', 'alt-1', 2, 12)),
    ...fBytes(24, Buffer.from([...fVarint(1, 1018), ...fStr(12, 'Gemini 3 Flash Preview')])),
  ])
  db.prepare('INSERT INTO gen_metadata VALUES(0, ?)').run(gen)
  db.prepare('INSERT INTO steps VALUES(0, ?)').run(step)
  const meta = readMetadata(db, 'sess-1', 1790000000000)
  const combined = combineDatabases([meta])
  assert.equal(combined.length, 1)
  assert.equal(combined[0].timestampMs, 1790000050000)
  assert.deepEqual(combined[0].totals, { uncachedInputTokens: 120, cachedInputTokens: 25, cacheCreationTokens: 5, outputTokens: 50, reasoningTokens: 12 })
  assert.deepEqual(combined[0].monitor, {
    requestDigest: combined[0].monitor.requestDigest, inputReported: false, readReported: false, writeReported: false, outputReported: false,
  })
  assert.equal(combined[0].monitor.requestDigest.includes('req-1'), false)
  assert.equal(antigravityRateModel('gemini-pro-orchestrator-neon'), 'gemini-4-neon')

  const zeroDb = new DatabaseSync(':memory:')
  t.after(() => zeroDb.close())
  zeroDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
  zeroDb.prepare('INSERT INTO steps VALUES(0, ?)').run(Buffer.from([
    ...fBytes(1, mkTs(1790000000)), ...fBytes(9, mkUsage(1018, 10, 0, 0, 'zero-request', 'zero-alt', 0, 0)),
  ]))
  const zeroRecord = combineDatabases([readMetadata(zeroDb, 'zero-session', 1790000000000)])[0]
  assert.deepEqual(zeroRecord.monitor, {
    requestDigest: zeroRecord.monitor.requestDigest, inputReported: true, readReported: true, writeReported: true, outputReported: true,
  })
  assert.deepEqual(zeroRecord.totals, { uncachedInputTokens: 10, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 })

  // Reject malformed varint (10th byte > 1), field number 0, bad wire type, truncated length, bad UTF-8.
  for (const bad of [
    Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]),
    Buffer.from([0x00]),
    Buffer.from([0x0b]),
    Buffer.from([0x12, 0x05, 0x01]),
    Buffer.from([0x0a, ...fBytes(1, Buffer.from(fBytes(4, Buffer.from([...fStr(11, 'ok')]))))]),
  ]) {
    const d = new DatabaseSync(':memory:')
    d.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
    d.prepare('INSERT INTO steps VALUES(0, ?)').run(bad)
    assert.throws(() => readMetadata(d, 's', 0))
    d.close()
  }
  const badUtf8 = new DatabaseSync(':memory:')
  badUtf8.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
  badUtf8.prepare('INSERT INTO steps VALUES(0, ?)').run(Buffer.from(fBytes(9, Buffer.from([...fVarint(2, 1), ...fBytes(11, Buffer.from([0xff, 0xfe]))]))))
  assert.throws(() => readMetadata(badUtf8, 's', 0))
  badUtf8.close()

  // Conflicting learned concrete models poison modelId=1018 so MODEL_IDS fallback is suppressed.
  const conflict = combineDatabases([
    { models: new Map([[1018, 'gemini-2.5-pro']]), candidates: [] },
    { models: new Map([[1018, 'gemini-3-flash-preview']]), candidates: [{
      record: { provider: 'antigravity', sessionId: 's', timestampMs: 100, model: '', totals: { uncachedInputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 }, reportedCostUsd: null, speed: 'standard', dedupeKey: 'k1' },
      modelId: 1018, modelQuality: 0, keys: ['k1'], timestampQuality: 0,
    }] },
  ])
  assert.equal(conflict[0].model, 'antigravity-model-1018')
})

test('AGY monitor evidence distinguishes reported zero and keeps cross-table conflicts poisoned across seeded orderings', () => {
  const candidate = (cacheRead, output, { hasRead = true, hasOutput = true, normalInput = 7, write = 3,
    inputReported = true, hasWrite = true } = {}) => ({
    record: { provider: 'antigravity', sessionId: 'private-session', timestampMs: 100, model: 'gemini-3-flash-preview',
      totals: { uncachedInputTokens: normalInput, cachedInputTokens: cacheRead, cacheCreationTokens: write, outputTokens: output, reasoningTokens: 0 },
      reportedCostUsd: null, speed: 'standard', dedupeKey: 'secret-request',
      monitor: { requestDigest: 'candidate-local', inputReported, readReported: hasRead,
        writeReported: hasWrite, outputReported: hasOutput } },
    modelId: 1018, modelQuality: 4, keys: ['stable-request-key'], timestampQuality: 1,
  })
  const candidates = [candidate(30, 10), candidate(20, 15), candidate(30, 10)]
  const r = makeRng(SEED + 0xa6f)
  for (let trial = 0; trial < 80; trial++) {
    const ordered = [...candidates]
    for (let i = ordered.length - 1; i > 0; i--) { const j = randInt(r, i + 1); [ordered[i], ordered[j]] = [ordered[j], ordered[i]] }
    const records = combineDatabases(ordered.map(item => ({ models: new Map(), candidates: [item] })))
    assert.equal(records.length, 1)
    assert.deepEqual(records[0].totals, { uncachedInputTokens: 7, cachedInputTokens: 30, cacheCreationTokens: 3, outputTokens: 15, reasoningTokens: 0 })
    assert.deepEqual(records[0].monitor, {
      requestDigest: records[0].monitor.requestDigest, inputReported: false, readReported: false,
      writeReported: true, outputReported: false,
    })
    assert.equal(records[0].monitor.requestDigest.includes('private-session'), false)
    assert.equal(records[0].monitor.requestDigest.includes('stable-request-key'), false)
  }
  const completeButLegacySumDiffers = combineDatabases([
    { models: new Map(), candidates: [candidate(30, 1, { normalInput: 70, write: 0 })] },
    { models: new Map(), candidates: [candidate(20, 1, { normalInput: 80, write: 0 })] },
  ])[0]
  assert.deepEqual(completeButLegacySumDiffers.totals, {
    uncachedInputTokens: 80, cachedInputTokens: 30, cacheCreationTokens: 0, outputTokens: 1, reasoningTokens: 0,
  })
  assert.equal(completeButLegacySumDiffers.monitor.inputReported, false)
  assert.equal(completeButLegacySumDiffers.monitor.outputReported, true)
  const completeAndPartial = combineDatabases([
    { models: new Map(), candidates: [candidate(30, 1, { normalInput: 70, write: 0 })] },
    { models: new Map(), candidates: [candidate(50, 1, { normalInput: 80, write: 0, inputReported: false, hasRead: false, hasWrite: false })] },
  ])[0]
  assert.equal(completeAndPartial.monitor.inputReported, false)
  assert.equal(completeAndPartial.monitor.readReported, false)
  const zeroAndMissing = combineDatabases([
    { models: new Map(), candidates: [candidate(0, 0, { hasRead: true, hasOutput: true })] },
    { models: new Map(), candidates: [candidate(0, 0, { hasRead: false, hasOutput: false })] },
  ])[0]
  assert.equal(zeroAndMissing.monitor.readReported, true)
  assert.equal(zeroAndMissing.monitor.outputReported, true)
})

test('limits boundary rules, readLimits notices/mocked fetch, and cache security/corruption recovery', async t => {
  assert.equal(codexLimits({ rateLimits: { primary: { usedPercent: 120, resetsAt: 1e12 } } })[0].resetsAt, 1e12)
  assert.equal(codexLimits({ rateLimits: { primary: { usedPercent: -5, resetsAt: 1e12 - 1 } } })[0].resetsAt, (1e12 - 1) * 1000)
  assert.deepEqual(usedPercent([{ label: 'a', remaining: 25, resetsAt: undefined, minutes: undefined }]), [75])
  assert.deepEqual(grokLimits(null), [])
  assert.equal(grokLimits({ config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: 1000, end: 1000 + 604800000 } } })[0].remaining, 100)
  assert.throws(() => agyLimits(null))
  assert.throws(() => codexLimits(null))
  assert.throws(() => cursorLimits(null))
  assert.throws(() => prepaid({ balance_infos: [{ currency: 'CNY', total_balance: '1e2', granted_balance: '0', topped_up_balance: '0' }] }))
  assert.equal(cursorLimits({ billingCycleStart: 1000, billingCycleEnd: 61000, planUsage: { totalPercentUsed: 10, autoPercentUsed: 10, apiPercentUsed: 5 } }).length, 3)

  const root = tempDir(t), dshDir = join(root, 'dsh'), grokDir = join(root, 'grok')
  mkdirSync(dshDir, { mode: 0o700 }); mkdirSync(grokDir, { mode: 0o700 })
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('deepseek')) return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '9.50', granted_balance: '0.50', topped_up_balance: '9.00' }] })
    return Response.json({ config: { creditUsagePercent: 20 } })
  })
  assert.match((await readLimits('dsh', { env: { DSH_HOME: dshDir } }, new AbortController().signal)).notice, /DeepSeek/)
  assert.equal((await readLimits('dsh', { env: { DSH_HOME: dshDir, DEEPSEEK_API_KEY: 'fake-test-key' } }, new AbortController().signal)).balances[0].remaining, '9.50')
  assert.match((await readLimits('cursor', { env: {} }, new AbortController().signal)).notice, /CURSOR_API_KEY/)
  assert.match((await readLimits('grok', { env: { GROK_HOME: grokDir, XAI_API_KEY: 'fake' } }, new AbortController().signal)).notice, /不提供/)

  // Cache refuses symlink, hardlink, and group/world-readable file; recovers from corrupt blob.
  const workDir = join(root, DESKTOP.files.workDirectory)
  inspectPrivateDirectory(workDir, { create: true })
  const goodPath = join(workDir, 'good.sqlite'), symPath = join(workDir, 'sym.sqlite'), openPath = join(workDir, 'open.sqlite'), linkPath = join(workDir, 'link.sqlite')
  const cache = usageCache(goodPath)
  assert.ok(cache)
  cache.put('secret-path', 'v1', [{ sessionId: 'secret-sid', timestampMs: 1, model: 'm', speed: 'standard', reportedCostUsd: null, dedupeKey: 'secret-dk', totals: { uncachedInputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 } }])
  cache.close()
  const rawDb = new DatabaseSync(goodPath)
  rawDb.prepare('UPDATE stats SET data = ?').run(zstdCompressSync('[null]'))
  rawDb.close()
  const reopened = usageCache(goodPath)
  assert.equal(reopened.get('secret-path', 'v1'), undefined)
  reopened.close()
  symlinkSync(goodPath, symPath)
  assert.equal(usageCache(symPath), undefined)
  writeFileSync(openPath, ''); chmodSync(openPath, 0o644)
  assert.equal(usageCache(openPath), undefined)
  const privateTarget = join(workDir, 'priv.sqlite'); writeFileSync(privateTarget, ''); chmodSync(privateTarget, 0o600); linkSync(privateTarget, linkPath)
  assert.equal(usageCache(linkPath), undefined)
})

test('reader handles truncated zstd frames, oversized/split lines, and warning-guarded prune; service handles resetCache/invalidate', async t => {
  const root = tempDir(t), dshDir = join(root, 'dsh'), codexDir = join(root, 'codex'), missingDir = join(root, 'missing')
  mkdirSync(dshDir); mkdirSync(codexDir)
  const now = Date.now()
  const validLine = JSON.stringify({ type: 'assistant/message', seq: 1, time: now, data: { message: { id: 'm1', source: { model: 'deepseek-v4-flash' } }, usage: { inputTokens: 10, outputTokens: 5 } } }) + '\n'
  const fullFrame = zstdCompressSync(validLine)
  writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), Buffer.concat([fullFrame, fullFrame.subarray(0, 6)]))
  let pruned = false
  resetHistory()
  const fakeCache = {
    get: () => undefined,
    put: (_k, _v, rows) => rows,
    prune: () => { pruned = true },
  }
  const ok = await scan([{ id: 'dsh', driver: 'dsh', dirs: [dshDir] }], 0, fakeCache)
  assert.equal(ok.warnings.length, 0)
  assert.equal(ok.sources[0].records.length, 1)
  assert.equal(pruned, true)

  // File permission / non-dir warning skips prune.
  pruned = false
  const fileAsDir = join(root, 'not-a-dir'); writeFileSync(fileAsDir, 'x')
  const warned = await scan([{ id: 'bad', driver: 'codex', dirs: [fileAsDir] }, { id: 'ok', driver: 'codex', dirs: [missingDir] }], 0, fakeCache)
  assert.deepEqual(warned.warnings, ['bad'])
  assert.equal(pruned, false)

  // Service invalidate rejects in-flight query and resetCache terminates worker cleanly.
  const service = usageService(root)
  t.after(() => service.close())
  const providers = [{ id: 'codex', driver: 'codex', plugin: true, usageAccess: true, generation: 'g1' }]
  const runtime = () => ({ env: {}, homePath: codexDir })
  const inflight = service.query({ mode: 'history', days: 7 }, providers, runtime)
  service.invalidate('codex')
  await assert.rejects(inflight)
  const fresh = await service.query({ mode: 'history', days: 7 }, providers, runtime)
  assert.deepEqual(fresh.rows, [])
  await service.resetCache()
  const afterReset = await service.query({ mode: 'history', days: 7, refresh: true }, providers, runtime)
  assert.deepEqual(afterReset.rows, [])
})
