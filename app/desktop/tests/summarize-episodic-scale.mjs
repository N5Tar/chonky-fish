import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = file => JSON.parse(readFileSync(new URL('../../../.ai/episodic-005/' + file + '.json', import.meta.url)))
const { queries } = read('corpus')
const keys = queries.flatMap(q => ['original', 'variant'].map(k => q.key + '/' + k)).sort()
assert.equal(new Set(keys).size, 86)
console.log(read('build'))
for (const size of [10, 100, 1000, 10000]) {
  const stats = {}
  const results = {}
  for (const method of ['title', 'body', 'vector', 'hybrid']) {
    const r = read(size + '-' + method)
    assert.equal(r.size, size)
    assert.equal(r.method, method)
    assert.equal(r.records.length, 172)
    const items = r.records.slice(0, 86)
    assert.deepEqual(items.map(([id, kind]) => id + '/' + kind).sort(), keys)
    const latencies = r.records.map(row => row[3]).sort((a, b) => a - b)
    const hits = (kind, limit) => items.filter(([, k, rank]) => k === kind && rank > 0 && rank <= limit).length
    const row = {
      original1: hits('original', 1), original3: hits('original', 3),
      variant1: hits('variant', 1), variant3: hits('variant', 3),
      coldMs: Math.round(r.setupMs + r.firstMs),
      p50: latencies[85], p95: latencies[Math.ceil(172 * 0.95) - 1],
      privateDelta: +(r.after[1] - r.before[1]).toFixed(1),
      peakRSS: r.after[2],
    }
    stats[method] = row
    results[method] = new Set(items.filter(([, , rank]) => rank).map(([id, kind]) => id + '/' + kind))
  }
  console.log(size)
  console.table(stats)
  for (const base of ['body', 'title']) {
    const gains = keys.filter(k => !results[base].has(k) && results.hybrid.has(k))
    const losses = keys.filter(k => results[base].has(k) && !results.hybrid.has(k))
    console.log(base, '→ hybrid', gains.length, losses.length)
    if (size === 10000) console.log({ gains, losses })
  }
}
