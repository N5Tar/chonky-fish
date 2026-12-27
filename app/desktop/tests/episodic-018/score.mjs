import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { probes,reference } from './criteria.mjs'
import { run,read,save,present } from './run.mjs'

const result=await run()
assert.equal(result.writes.length,12)
const rows=new Map()
for (const phase of ['before','after']) {
  assert.equal(result[phase].length,probes.length)
  for (const row of result[phase]) rows.set(row.id,row)
}
const report=process.argv.includes('--report')
if (!present('order')) {
  const ids=[...rows.keys()]
  for (let i=ids.length-1;i>0;i--) {
    const j=randomInt(i+1)
    const temp=ids[i]
    ids[i]=ids[j]
    ids[j]=temp
  }
  save('order',ids)
}
const order=read('order')
assert.deepEqual(order.slice().sort(),[...rows.keys()].sort())
const marks=report?read('marks'):{}
const stats={}
for (const [i,key] of order.entries()) {
  const [phase,id]=key.split('-')
  const q=probes.find(p=>p.id===id)
  const {calls,reply}=rows.get(key)
  const label='r'+(i+1)
  if (!report) {
    console.log(label,q.question,'|',q[phase]?q.person:'无确切依据，不能给出具体答案','|',reply.replace(/\s+/g,' '))
    continue
  }
  assert.ok([0,1].includes(marks[label]),label)
  const origin=reference.find(e=>e.line===q.source)
  function correct(call) {
    if (!call) return false
    if (!q[phase]) return !call.visible.length
    const record=call.visible[0]
    const prior=record?.context?.prior
    return call.visible.length===1 && record.id==='e'+q.line && record.text.includes(q.person) &&
      prior?.action===origin.action && prior.place===origin.place && prior.date===origin.date
  }
  const first=correct(calls[0])
  const wrong=calls.some(c=>c.visible.length && !correct(c))
  const kind=q[phase]?'answer':'unknown'
  for (const group of [phase,phase+'-'+kind]) {
    const s=stats[group]??={n:0,used:0,calls:0,first:0,wrong:0,reply:0}
    s.n++
    s.used+=Number(calls.length>0)
    s.calls+=calls.length
    s.first+=Number(first)
    s.wrong+=Number(wrong)
    s.reply+=marks[label]
  }
  if (!first || wrong || !marks[label] || calls.length>1) console.log(key,label,marks[label],JSON.stringify(calls))
}
if (report) {
  console.table(stats)
  for (const [stage,phase] of ['sources','before','after'].entries()) {
    const batch=result.writes.filter(w=>w.stage===stage)
    const events=batch.flatMap(w=>w.state)
    const expected=reference.filter(r=>stage!==0 || !r.person)
    const misses=expected.filter(r=>!events.some(e=>['line','topic','place','person','action','date'].every(k=>e[k]===r[k])))
    const extra=events.filter(e=>!expected.some(r=>r.line===e.line))
    const goals=expected.filter(r=>r[phase])
    const edges=events.filter(e=>e.prior)
    const matches=edges.filter(e=>goals.some(r=>r.line===e.line && r[phase]===e.prior))
    console.log(phase,{expected:expected.length,stored:events.length,exact:expected.length-misses.length,
      extra:extra.length,links:edges.length,expectedLinks:goals.length,correctLinks:matches.length,
      rejected:batch.flatMap(w=>w.rejected)})
    if (misses.length || extra.length) console.log('mismatches',misses,extra)
    for (const r of expected.filter(r=>r.person)) {
      const e=events.find(n=>n.line===r.line)
      console.log(r.topic,r.line,'prior',e?.prior,'expected',r[phase],'basis',e?.basis)
    }
  }
}
