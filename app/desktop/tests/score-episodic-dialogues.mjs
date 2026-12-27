// 007 默认仅展示隐藏组别的回答。判读结束后用 --report 读取人工标签并揭晓分组。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import stories from './episodic-dialogues.mjs'

const dir = new URL('../../../.ai/episodic-007/', import.meta.url)
const read = name => readFileSync(new URL(name, dir), 'utf8').trim()
const order = JSON.parse(read('order.json'))
const records = read('replies.jsonl').split(/\r?\n/).map(s => JSON.parse(s))
const byId = new Map(records.map(r => [r.id, r]))
assert.equal(records.length, 192)
assert.equal(byId.size, 192)
const arms = ['empty', 'plain', 'tagged', 'three']
const report = process.argv.includes('--report')
const marks = report ? JSON.parse(read('marks.json')) : {}
const grouped = Object.fromEntries(arms.map(arm => [arm, []]))
const kinds = process.argv.slice(2).filter(a => !a.startsWith('--'))
for (const { id, input, kind, goal } of stories) {
  const sequence = order[id]
  assert.deepEqual([...sequence].sort(), arms)
  const show = !report && (!kinds.length || kinds.includes(kind))
  if (show) console.log(id, input, '|', goal)
  if (report) assert.match(marks[id], /^[0-3]{4}$/, id)
  sequence.forEach((arm, i) => {
    const result = byId.get(id + '/' + arm)
    assert.ok(result.reply.trim())
    if (show) console.log('ABCD'[i], result.reply.replace(/\s+/g, ' '))
    if (report) grouped[arm].push({ ...result, kind, mark: Number(marks[id][i]) })
  })
}
if (report) {
  const summary = {}
  for (const [arm, rows] of Object.entries(grouped)) {
    const stats = {}
    for (const { kind } of stories) stats[kind] ??= 0
    for (const row of rows) stats[row.kind] += row.mark & 1
    stats.pass = rows.filter(r => r.mark & 1).length
    stats.natural = rows.filter(r => r.mark & 2).length
    stats.both = rows.filter(r => r.mark === 3).length
    stats.truncated = rows.filter(r => r.finish !== 'stop').length
    stats.input = rows.reduce((n,r) => n+r.input, 0)
    stats.output = rows.reduce((n,r) => n+r.generated, 0)
    const times = rows.filter(r => r !== records[0] && r.id !== records[0].id).map(r => r.ms).sort((a,b) => a-b)
    stats.p50 = times[Math.ceil(times.length * 0.5)-1]
    stats.p95 = times[Math.ceil(times.length * 0.95)-1]
    summary[arm] = stats
  }
  console.table(summary)
  console.log('First request (ms)', records[0].ms)
  for (const [a,b] of [['empty','plain'],['plain','tagged'],['tagged','three']]) {
    const changed = grouped[a].map((r,i) => (grouped[b][i].mark & 1) - (r.mark & 1))
    console.log(a, '→', b, 'gains', changed.filter(x => x > 0).length, 'losses', changed.filter(x => x < 0).length)
  }
}
