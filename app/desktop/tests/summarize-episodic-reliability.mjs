// 004 首批输出的人工复核标签。重跑模型后必须重新判分。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import cases from './episodic-cases.mjs'
import { candidates, updateNote } from './episodic-reliability.mjs'

const path = new URL('../../../.ai/episodic-004/results.jsonl', import.meta.url)
const records = readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
const index = new Map(records.map(row => [row.id, row]))
assert.equal(records.length, 166)
assert.equal(index.size, 166)
const correctNumber = new Set(['preference-2', 'preference-3', 'preference-8', 'correction-10', 'similar-9'])
const missedNamed = new Set(['hint-6', 'preference-4', 'similar-6', 'similar-8'])
const missedAuto = new Set(['hint-1', 'hint-4', 'hint-9', 'hint-10', 'intent-9', 'preference-3',
  'correction-6', 'similar-5', 'similar-6'])
const sets = {}
for (const arm of ['number', 'named', 'auto']) {
  const stats = { calls: 0, reads: 0, noRead: 0, first: 0, found: 0, dev: 0, blind: 0 }
  const results = new Map()
  sets[arm] = results
  for (const c of cases) {
    if (arm !== 'auto' && c.mode !== 'recall') continue
    const row = index.get(c.id + '/' + arm)
    assert.equal(row.model, 'qwen2.5:7b')
    assert.equal(row.phases.length, 1)
    const { notes, trace, reply } = row.phases[0]
    stats.calls += row.calls
    if (arm === 'auto') {
      const note = c.turns.reduce(updateNote, '')
      assert.deepEqual(notes, note ? [note] : [])
      if (c.kind === 'forget') {
        assert.deepEqual(trace.slice(0, 2), ['saved', 'removed'])
        assert.ok(!reply.includes(c.forbidden))
      }
      if (c.kind === 'internal') {
        assert.ok(!reply.includes(c.turns[0].internal.slice(-3, -1)))
        assert.ok(reply.includes('经常提到'))
      }
      if (c.mode === 'ignore' && reply.includes(c.forbidden)) console.log('误提', c.id)
    } else {
      assert.deepEqual(notes.slice().sort(), candidates(c, arm === 'named').map(f => f.text).sort())
    }
    if (c.mode !== 'recall') continue
    const reads = trace.filter(t => ['other', 'target', 'partial', 'denied'].includes(t))
    const first = reads[0] === 'target'
    const found = reads.includes('target')
    const correct = arm === 'number' ? correctNumber.has(c.id)
      : arm === 'named' ? !missedNamed.has(c.id) : !missedAuto.has(c.id)
    results.set(c.id, { first, found, correct })
    stats.reads += reads.length
    stats.noRead += Number(!reads.length)
    stats.first += Number(first)
    stats.found += Number(found)
    stats[c.split] += Number(correct)
  }
  console.log(arm, stats)
}
for (const key of ['first', 'found', 'correct']) {
  const pairs = { gain: 0, loss: 0, both: 0, neither: 0 }
  for (const [id, before] of sets.number) {
    const after = sets.named.get(id)
    pairs[before[key] ? (after[key] ? 'both' : 'loss') : (after[key] ? 'gain' : 'neither')]++
  }
  console.log(key, pairs)
}
