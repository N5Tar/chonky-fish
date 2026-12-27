import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const dir = new URL('../../../.ai/episodic-006/', import.meta.url)
const { rows, params } = JSON.parse(readFileSync(new URL('gate.json', dir)))
const dev = rows.filter(r => r.split === 'dev')
const test = rows.filter(r => r.split === 'test')
assert.equal(dev.length, 70)
assert.equal(test.length, 162)
const numeric = action => ['1','2','3'].includes(action)
const correct = (r, a) => numeric(a) && r.ids[Number(a)-1] === r.target
function report(name, choose) {
  const stats = {}
  for (const r of test) {
    const a = choose(r)
    const s = stats[r.kind] ??= { hit: 0, wrong: 0, ask: 0, none: 0, quiet: 0 }
    s[numeric(a) ? (correct(r,a) ? 'hit' : 'wrong') : a]++
  }
  console.log(name)
  console.table(stats)
}
console.log(params)
for (const method of Object.keys(params)) report(method, r => r.decisions[method])
// 敏感性分析仅改变误用代价，仍仅在校准组选择参数。
for (const penalty of [1, 2, 4]) {
  let best = -Infinity, rule, threshold, gap
  for (let i = 0; i <= 100; i++) for (let j = 0; j <= 20; j++) {
    const decide = r => r.scores[0] < i/100 ? 'none' : r.scores[0]-r.scores[1] < j/100 ? 'ask' : '1'
    let value = 0
    for (const r of dev) {
      const a = decide(r)
      if (a === 'ask') value += r.kind === 'ambiguous' ? 1 : -0.25
      if (a === '1') value += correct(r, a) ? 1 : -penalty
    }
    if (value >= best) {
      best = value
      rule = decide
      threshold = i/100
      gap = j/100
    }
  }
  console.log({ penalty, threshold, gap, best })
  if (penalty === 4) assert.deepEqual([threshold, gap], params.margin)
  else report('sensitivity', rule)
}
console.log('Top 3 available', test.filter(r => r.ids.includes(r.target)).length)
if (!process.argv.includes('--scores-only')) {
  const list = readFileSync(new URL('evidence.jsonl', dir), 'utf8').trim().split(/\r?\n/).map(s => JSON.parse(s))
  const byKey = new Map(list.map(item => [item.id, item]))
  assert.equal(list.length, rows.length)
  assert.equal(byKey.size, rows.length)
  const choose = r => byKey.get(r.key).action
  for (const r of rows) assert.ok(['1','2','3','ask','none','quiet'].includes(choose(r)))
  report('evidence', choose)
  const pairs = test.filter(r => r.kind === 'answer' && correct(r, choose(r)))
  const removed = pairs.map(r => byKey.get(r.key + '/removed').action)
  console.log('Paired', pairs.length, 'rejected after removal', removed.filter(a => a === 'none').length,
    'wrong use after removal', removed.filter(numeric).length)
  const times = list.slice(1).map(r => r.ms).sort((a,b) => a-b)
  console.log('first/p50/p95 ms', list[0].ms, ...[0.5,0.95].map(q => times[Math.ceil(q*times.length)-1]))
  console.log('wrong use', test.filter(r => numeric(choose(r)) && !correct(r, choose(r))).map(r => r.key))
}
