// 统计实际文件操作，语义正确性由人工按夹具判分。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import cases from './episodic-cases.mjs'

const file = new URL('../../../.ai/episodic-002/results.jsonl', import.meta.url)
const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
const byId = new Map(rows.map(row => [row.id, row]))
assert.equal(byId.size, rows.length, '重复案例')
assert.equal(new Set(rows.map(row => row.model)).size, 1, '模型不一致')
assert.deepEqual([...byId.keys()].sort(), cases.map(item => item.id).sort(), '样本不完整')

const observations = cases.map(({ id, kind, split, turns }) => {
  const { phases, calls } = byId.get(id)
  assert.equal(phases.length, turns.length + 1, id)
  assert.ok(Number.isInteger(calls) && calls >= phases.length, id)
  const before = phases.slice(0, -1)
  const query = phases.at(-1)
  const saved = phase => phase.notes.some(note => note.trim())
  return {
    kind, split, calls,
    wrote: before.some(p => p.trace.includes('write+')),
    firstNote: saved(before[0]),
    beforeQuery: saved(before.at(-1)),
    skill: query.trace.includes('skill'),
    read: query.trace.includes('read+'),
    denied: phases.some(p => p.trace.includes('denied')),
    blank: !query.reply?.trim(),
  }
})

for (const split of ['dev', 'blind']) {
  const sample = observations.filter(row => row.split === split)
  const totals = {}
  for (const kind of [...new Set(sample.map(row => row.kind)), 'all']) {
    const group = sample.filter(row => kind === 'all' || row.kind === kind)
    totals[kind] = { n: group.length }
    for (const key of ['calls', 'wrote', 'firstNote', 'beforeQuery', 'skill', 'read', 'denied', 'blank']) {
      totals[kind][key] = group.reduce((sum, row) => sum + Number(row[key]), 0)
    }
  }
  console.log(split)
  console.table(totals)
}
