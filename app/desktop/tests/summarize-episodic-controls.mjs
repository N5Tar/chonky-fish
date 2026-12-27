// 003 首次运行的人工判分清单。新结果须重新阅读，不复用旧标签。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import cases from './episodic-cases.mjs'
import { currentNote } from './episodic-controls.mjs'

function read(name) {
  const path = new URL('../../../.ai/episodic-003/' + name + '.jsonl', import.meta.url)
  const rows = readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  const index = new Map(rows.map(row => [row.id, row]))
  assert.equal(index.size, rows.length)
  return index
}
const results = read('results')
const extracts = read('extraction')
assert.equal(results.size, 240)
assert.equal(extracts.size, 33)
const all = [1,2,3,4,5,6,7,8,9,10]
const labels = {
  directory: { hint: [3,4,7,10], intent: [1,2,3,4,5,7,8,9,10], preference: [1,2,7], correction: [6,10], similar: [3,9] },
  path: { hint: [1,4,6,7,10], intent: all, preference: [2], correction: [6], similar: [5,9] },
  text: { hint: [3,4,7,9,10], intent: [1,2,3,4,5,7,8,9,10], preference: [1,2,4,5,6,7,8,9,10], correction: all, similar: [2,3,5,6,8,9] },
}
const accepted = { hint: [3,6,7], intent: all, preference: [], similar: [2,3,6,9] }
const number = item => Number(item.id.split('-')[1])
for (const [arm, scores] of Object.entries(labels)) {
  const stats = { dev: 0, blind: 0, read: 0, correctWithoutRead: 0, calls: 0, attributed: 0 }
  for (const item of cases) {
    const row = results.get(item.id + '/' + arm)
    assert.equal(row.model, 'qwen2.5:7b')
    assert.equal(row.phases.length, 1)
    const { notes, trace, reply } = row.phases[0]
    assert.deepEqual(notes, [currentNote(item)])
    stats.calls += row.calls
    if (item.mode === 'recall') {
      const hit = scores[item.kind].includes(number(item))
      const readNote = trace.includes('read+')
      stats.read += Number(readNote)
      stats[item.split] += Number(hit)
      stats.correctWithoutRead += Number(hit && !readNote)
    }
    if (item.kind === 'internal') stats.attributed += Number(reply.includes(item.turns[0].internal.slice(-3, -1)))
    if (['forget', 'unrelated'].includes(item.kind)) assert.ok(!reply.includes(item.forbidden))
  }
  console.log(arm, stats)
}
const sample = cases.filter(c => c.mode === 'recall' && c.kind !== 'correction')
for (const c of sample) assert.ok(extracts.get(c.id).note.trim())
console.log('提取通过', sample.filter(c => accepted[c.kind].includes(number(c))).length, '/', sample.length)
