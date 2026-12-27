// 008. Re-run saved tool calls offline to verify evidence before judging replies.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createSearch } from './index.mjs'

const read = name => readFileSync(new URL('../../../../.ai/episodic-008/' + name, import.meta.url), 'utf8')
const cases = JSON.parse(read('cases.json'))
const rows = read('gpt.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line))
const index = new Map(rows.map(row => [row.id, row]))
assert.equal(index.size, rows.length)
assert.equal(index.size, cases.length)
const report = process.argv.includes('--report')
const marks = report ? JSON.parse(read('marks.json')) : {}
const search = await createSearch()
const stats = {}
try {
  for (const {id, message, goal, target} of cases) {
    const row = index.get(id + '/tool')
    assert.ok(row.reply.trim() && row.model === 'gpt-6.3-astra' && row.ms > 0)
    const {calls} = row
    const seen = new Set()
    for (const {query, source, recordId, result} of calls) {
      assert.ok(query.trim())
      const records = await search.query({query, source, id: recordId})
      assert.deepEqual(records.map(r => r.id), result, id)
      for (const r of records) seen.add(r.id)
    }
    if (!report) {
      console.log(id, message, '|', goal, '\n', row.reply)
      continue
    }
    assert.ok([0, 1].includes(marks[id]), id)
    const group = target ? (id.startsWith('legacy') ? 'legacy' : 'new') : id.replace(/\d+$/, '')
    const s = stats[group] ??= {n:0, used:0, calls:0, any:0, firstHit:0, hit:0, pass:0}
    s.n++
    s.used += Number(calls.length > 0)
    s.calls += calls.length
    s.any += Number(seen.size > 0)
    s.firstHit += Number(calls[0]?.result.includes(target) ?? false)
    s.hit += Number(seen.has(target))
    s.pass += marks[id]
    console.log(id, target, marks[id], JSON.stringify(calls))
  }
} finally {
  search.close()
}
if (report) {
  console.table(stats)
  const times = rows.map(r => r.ms).sort((a,b) => a-b)
  console.log('p50/p95 ms', ...[.5,.95].map(q => times[Math.ceil(q * times.length)-1]))
}
