import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { phases } from './scenes.mjs'
import { criteria } from './criteria.mjs'
import { plan, load, rebuild } from './store.mjs'

const folder = fileURLToPath(new URL('../../../../.ai/episodic-010/', import.meta.url))
const revision = process.argv.find(s => s.startsWith('--revision='))?.slice('--revision='.length)
if (revision !== undefined) assert.match(revision,/^[a-f0-9]{64}$/)
const root = revision ? join(folder,revision) : folder
const read = id => JSON.parse(readFileSync(join(root,'synthetic-eval',id+'.json'),'utf8'))
const report = process.argv.includes('--report')
const marks = report ? read('marks') : {}
let records = []
const stats = {}
const probeTimes = []
for (const {name,chat,questions} of phases) {
  assert.deepEqual(Object.keys(questions),Object.keys(criteria[name]))
  const write = read(name+'-write'), restart = read(name+'-read')
  const extraction = read(name+'-extract')
  assert.equal(extraction.model,'gpt-6.3-astra')
  assert.equal(read(name+'-chat').turns.length,chat.length)
  const changes = JSON.parse(extraction.reply.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'')).changes
  const ids = [...write.ids]
  const prior = records
  records = plan(records,changes,chat,()=>ids.shift())
  assert.equal(ids.length,0)
  assert.equal(createHash('sha256').update(JSON.stringify(records)).digest('hex'),write.state)
  assert.equal(restart.state,write.state)
  assert.equal(restart.count,Object.keys(questions).length)
  if (report) {
    const unchanged = prior.filter(old => records.some(r => r.id === old.id && JSON.stringify(r) === JSON.stringify(old)))
    console.log(name, 'same ID and content:', unchanged.length, 'removed:', prior.filter(old => !records.some(r => r.id===old.id)).map(r => r.title))
    assert.equal(marks[name].length,restart.count)
    assert.match(marks[name],/^[01]+$/)
    console.log(name, 'write ops:', changes.map(c=>c.op+'('+c.lines.join(',')+')').join(' '))
    for (const r of records) console.log(r.id,r.revision,r.title,r.terms.join('|'),r.text)
  }
  const s = stats[name] = {records:records.length,n:0,used:0,calls:0,nonempty:0,pass:0}
  const engine = rebuild(records)
  for (const [key,message] of Object.entries(questions)) {
    const id = name+'-q-'+key
    const row = read(id)
    assert.equal(row.id,id)
    assert.equal(row.model,extraction.model)
    assert.ok(row.reply.trim() && row.ms>0)
    probeTimes.push(row.ms)
    for (const call of row.calls) {
      assert.deepEqual(engine.search(message,call.query).map(r=>r.id),call.result)
    }
    if (report) {
      const score = Number(marks[name][s.n])
      s.pass += score
      console.log(id,score, JSON.stringify(row.calls))
    } else {
      console.log(name,key,message,'|',criteria[name][key],'\n ',row.reply)
    }
    s.n++
    s.used += Number(row.calls.length > 0)
    s.calls += row.calls.length
    s.nonempty += Number(row.calls.some(c=>c.result.length))
  }
  engine.close()
}
const library = join(root,'managed')
assert.deepEqual(load(library),records)
if (report) {
  console.table(stats)
  probeTimes.sort((a,b) => a-b)
  console.log('probe p50/p95 ms', ...[.5,.95].map(q => probeTimes[Math.ceil(q*probeTimes.length)-1]))
  const content = JSON.stringify([readdirSync(library),records])
  const probes = ['青石桥','阿棠','长杆','阿珂','抄网','红围巾','松露','青柠','白塔公园','小钟','麦芽','南瓜粥']
  console.log('Final active filenames and records, matching terms:', probes.filter(s=>content.includes(s)))
}
