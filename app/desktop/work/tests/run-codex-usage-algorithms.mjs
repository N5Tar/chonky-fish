import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { initialCodexScanState, parseCodexLine } from '../usage/algorithms/codex.ts'
import { monitorEvidenceDigest } from '../usage/algorithms/monitor-evidence.ts'

const legacyDigest = (domain, ...parts) => createHash('sha256').update(JSON.stringify([domain, ...parts])).digest('hex')
const line = (type, timestamp, payload) => JSON.stringify({ type, timestamp, payload })

test('monitor evidence digest preserves the JSON tuple and SHA-256 hex contract', () => {
  for (const [domain, parts] of [
    ['codex-request', ['session/秘密', 'turn:"id"', 'response-1']],
    ['native-turn', ['', 'turn\\id']],
    ['', []],
  ]) assert.equal(monitorEvidenceDigest(domain, ...parts), legacyDigest(domain, ...parts))
})

test('Codex records preserve monitor digests, response dedupe keys, and turn attribution', () => {
  const state = initialCodexScanState()
  const timestamp = '2026-12-30T12:00:00.000Z'
  const timestampMs = Date.parse(timestamp)
  const usage = { input_tokens: 120, cached_input_tokens: 10, cache_write_input_tokens: 10,
    output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 140 }
  assert.deepEqual(parseCodexLine(line('session_meta', timestamp, { id: 'session', model_provider: 'openai' }), state), [])
  assert.deepEqual(parseCodexLine(line('turn_context', timestamp, { model: 'gpt-test', turn_id: 'turn-a' }), state), [])

  const first = parseCodexLine(line('token_usage_record', timestamp, { response_id: 'response-1', usage }), state)
  assert.equal(first.length, 1)
  assert.deepEqual(first[0], {
    provider: 'codex', timestampMs, model: 'gpt-test', sessionId: 'session',
    totals: { uncachedInputTokens: 100, cachedInputTokens: 10, cacheCreationTokens: 10, outputTokens: 20, reasoningTokens: 5 },
    reportedCostUsd: null, speed: 'standard', unresolvedServiceTierTurnId: 'turn-a',
    dedupeKey: JSON.stringify(['codex', 'session', 'response-1']),
    monitor: {
      requestDigest: legacyDigest('codex-request', 'session', 'turn-a', 'response-1'),
      turnDigest: legacyDigest('native-turn', 'session', 'turn-a'),
      inputReported: true, readReported: true, writeReported: true, outputReported: true,
    },
  })

  const second = parseCodexLine(line('token_usage_record', timestamp, { response_id: 'response-2', usage }), state)[0]
  assert.equal(second.monitor.turnDigest, first[0].monitor.turnDigest)
  assert.notEqual(second.dedupeKey, first[0].dedupeKey)
  parseCodexLine(line('turn_context', timestamp, { model: 'gpt-test', turn_id: 'turn-b' }), state)
  const third = parseCodexLine(line('token_usage_record', timestamp, { response_id: 'response-3', usage }), state)[0]
  assert.equal(third.monitor.turnDigest, legacyDigest('native-turn', 'session', 'turn-b'))
  assert.notEqual(third.monitor.turnDigest, first[0].monitor.turnDigest)
})

test('Codex token validation still rejects unsafe or inconsistent usage', () => {
  const state = initialCodexScanState()
  const timestamp = '2026-12-30T12:00:00.000Z'
  parseCodexLine(line('session_meta', timestamp, { id: 'session' }), state)
  parseCodexLine(line('turn_context', timestamp, { model: 'gpt-test', turn_id: 'turn' }), state)
  for (const usage of [
    { input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: 0 },
    { input_tokens: 10, cached_input_tokens: 11, output_tokens: 0 },
    { input_tokens: 10, output_tokens: 2, reasoning_output_tokens: 3 },
    { input_tokens: 10, output_tokens: 2, total_tokens: 11 },
  ]) {
    assert.deepEqual(parseCodexLine(line('token_usage_record', timestamp, { response_id: 'invalid', usage }), state), [])
  }
})
