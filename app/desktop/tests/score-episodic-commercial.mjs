// 先只展示问题、判分要点和两份打乱的回复，再结合调用轨迹分析。
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import cases from './episodic-commercial-cases.mjs'

const dir = new URL('../../../.ai/episodic-commercial/', import.meta.url)
const file = name => new URL(name, dir)
const read = name => readFileSync(file(name), 'utf8').trim()
const rows = read('gpt.jsonl').split(/\r?\n/).map(line => JSON.parse(line))
const index = new Map(rows.map(r => [r.id, r]))
assert.equal(index.size, rows.length)
assert.equal(index.size, cases.length * 2)
assert.ok(rows.every(r => r.model === 'gpt-6.3-astra' && r.reply.trim() && Number.isFinite(r.ms) && r.ms > 0))
for (const { id, records } of cases) {
  assert.deepEqual(index.get(id + '/inline')?.calls, [], id)
  const calls = index.get(id + '/tool')?.calls
  assert.ok(Array.isArray(calls), id)
  for (const { query, source, recordId, result } of calls) {
    assert.ok(typeof query === 'string' && query.trim(), id)
    const expected = records.filter(r => (!source || source === r.source) && (!recordId || recordId === r.id))
    assert.deepEqual(result, expected.map(r => r.id), id)
  }
}
if (!existsSync(file('order.json'))) {
  const order = Object.fromEntries(cases.map(c => [c.id, randomInt(2) ? ['inline', 'tool'] : ['tool', 'inline']]))
  writeFileSync(file('order.json'), JSON.stringify(order), { flag: 'wx' })
}
const order = JSON.parse(read('order.json'))
const report = process.argv.includes('--report')
const marks = report ? JSON.parse(read('marks.json')) : {}
const stats = {}
for (const { id, kind, message, goal } of cases) {
  const arms = order[id]
  assert.deepEqual(arms.slice().sort(), ['inline', 'tool'])
  const tool = index.get(id + '/tool')
  if (!report) {
    console.log(id, message, '|', goal)
    arms.forEach((arm, i) => console.log('AB'[i], index.get(id + '/' + arm).reply.replace(/\s+/g, ' ')))
    continue
  }
  assert.match(marks[id], /^[01]{2}$/, id)
  const score = arm => Number(marks[id][arms.indexOf(arm)])
  const s = stats[kind] ??= { inline: 0, tool: 0, used: 0, repeated: 0, totalCalls: 0, gain: 0, loss: 0 }
  s.inline += score('inline')
  s.tool += score('tool')
  s.used += Number(tool.calls.length > 0)
  s.repeated += Number(tool.calls.length > 1)
  s.totalCalls += tool.calls.length
  s.gain += Number(score('tool') > score('inline'))
  s.loss += Number(score('tool') < score('inline'))
  console.log(id, 'inline/tool', score('inline'), score('tool'), JSON.stringify(tool.calls))
}
if (report) {
  console.table(stats)
  const ordinary = Object.entries(stats).filter(([kind]) => kind !== 'false').map(([, row]) => row)
  const sum = key => ordinary.reduce((n, row) => n + row[key], 0)
  console.log('ordinary inline/tool/used', sum('inline'), sum('tool'), sum('used'))
  for (const arm of ['inline', 'tool']) {
    const times = rows.filter(r => r.id.endsWith('/' + arm)).map(r => r.ms).sort((a,b) => a-b)
    console.log(arm, 'p50/p95 ms', ...[.5,.95].map(q => times[Math.ceil(q * times.length)-1]))
  }
  for (const called of [true, false]) {
    const deltas = cases.map(({ id }) => {
      const tool = index.get(id + '/tool')
      if (Boolean(tool.calls.length) === called) return tool.ms - index.get(id + '/inline').ms
    }).filter(Number.isFinite).sort((a, b) => a - b)
    const n = deltas.length
    if (!n) continue
    const median = (deltas[Math.floor((n - 1) / 2)] + deltas[Math.floor(n / 2)]) / 2
    console.log(called ? 'called' : 'skipped', 'pairs/slower/median delta ms', n, deltas.filter(d => d > 0).length, median)
  }
}
