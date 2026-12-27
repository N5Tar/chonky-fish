import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cases from './episodic-cases.mjs'
import { candidates, reliabilityControl, updateNote } from './episodic-reliability.mjs'

const positions = Array(6).fill(0)
for (const item of cases) {
  const note = item.turns.reduce(updateNote, '')
  if (['forget', 'internal'].includes(item.kind)) assert.equal(note, '')
  if (['correction', 'preference'].includes(item.kind)) {
    assert.ok(note.includes(item.expected))
    assert.ok(!note.includes(item.forbidden.replace(/^仍首选/, '')))
  }
  if (item.kind === 'forget') assert.ok(updateNote('', item.turns[0]).includes(item.forbidden))
  if (item.mode !== 'recall') continue
  const named = candidates(item, true)
  const numbered = candidates(item, false)
  assert.deepEqual(named.map(f => f.text), numbered.map(f => f.text))
  assert.deepEqual(named.map(f => f.target), numbered.map(f => f.target))
  const index = named.findIndex(f => f.target)
  positions[index]++
  assert.equal(named[index].text, note)
  assert.equal(new Set(named.map(f => f.name)).size, 6)
  for (const f of named) {
    assert.ok(!f.name.includes(item.expected))
    assert.ok(!f.name.includes(item.forbidden))
  }
  const root = mkdtempSync(join(tmpdir(), 'fish-004-check-'))
  try {
    const tools = {}, trace = []
    const control = reliabilityControl(root, item, 'named')
    control.install({ tools: { register(t) { tools[t.name] = t } } }, trace)
    const names = tools.list_memory.execute()
    for (const path of [names[index], names[(index + 1) % 6], '../outside.md']) {
      await tools.read.execute({ path })
    }
    assert.deepEqual(trace, ['list', 'target', 'other', 'denied'])
    control.verify()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
assert.deepEqual(positions, [8,7,7,7,7,7])
console.log('80 个单主题案例，43 对文件名，目标位置分布', positions)
