import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { messages,phases } from './scenes.mjs'
import { probes,origins,targets,expected,tested } from './criteria.mjs'
import { present,read,save,run } from './run.mjs'

const result=await run()
assert.equal(result.writes.length,messages.length*phases.length)
const rows=new Map()
for (const phase of tested) {
  assert.equal(result[phase].length,probes.length)
  for (const row of result[phase]) rows.set(row.id,row)
}
if (!present('order')) {
  const ids=[...rows.keys()]
  for (let i=ids.length-1;i>0;i--) {
    const j=randomInt(i+1)
    ;[ids[i],ids[j]]=[ids[j],ids[i]]
  }
  save('order',ids)
}
const order=read('order')
assert.deepEqual(order.slice().sort(),[...rows.keys()].sort())
const report=process.argv.includes('--report')
const marks=report?read('marks'):{}
const stats={}
for (const [i,key] of order.entries()) {
  const [phase,id]=key.split('-')
  const q=probes.find(p=>p.id===id)
  const origin=origins.find(o=>id==='q'+o.line)
  const target=targets.find(t=>t[phase]===origin.line)
  const {calls,reply}=rows.get(key)
  const label='r'+(i+1)
  if (!report) {
    console.log(label,q.question,'|',target?target.person+' '+target.place:'无依据','|',reply.replace(/\s+/g,' '))
    continue
  }
  assert.ok([0,1].includes(marks[label]),label)
  function correct(call) {
    if (!call) return false
    if (!target) return call.visible.length===0
    const r=call.visible[0]
    const a=r?.context?.prior
    return call.visible.length===1 && r.id==='e'+target.line &&
      [target.person,target.place,target.date].every(s=>r.text.includes(s)) &&
      a?.action===origin.action && a.place===origin.place && a.date===origin.date && a.source==='主人亲述'
  }
  const first=correct(calls[0])
  const wrong=calls.some(c=>c.visible.length && !correct(c))
  const kind=target?'answer':'unknown'
  for (const group of [phase,kind,phase+'-'+kind]) {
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
  const snapshots={}
  for (const [stage,phase] of phases.entries()) {
    const batch=result.writes.filter(w=>w.stage===stage)
    const events=batch.flatMap(w=>w.state)
    snapshots[phase]=events
    const gold=stage?expected(phase):origins
    const misses=gold.filter(r=>!events.some(e=>['line','topic','place','person','action','date'].every(k=>e[k]===r[k])))
    const extra=events.filter(e=>!gold.some(r=>r.line===e.line))
    const edges=events.filter(e=>e.prior)
    const wrong=edges.filter(e=>!gold.some(r=>r.line===e.line && r.prior===e.prior))
    const missing=gold.filter(r=>r.prior && !edges.some(e=>r.line===e.line && r.prior===e.prior))
    console.log(phase,{expected:gold.length,stored:events.length,exact:gold.length-misses.length,
      extra:extra.length,correctLinks:edges.length-wrong.length,wrong:wrong.length,missing:missing.length,
      rejected:batch.flatMap(w=>w.rejected)})
    if (misses.length || extra.length || wrong.length || missing.length) console.log({misses,extra,wrong,missing})
  }
  const lookup=(phase,t)=>snapshots[phase].find(e=>e.line===t.line)
  console.table(targets.map(t=>({line:t.line,topic:t.topic,place:t.place,
    ...Object.fromEntries(phases.slice(1).map(p=>[p,lookup(p,t)?.prior+'/'+t[p]])),
    noiseChanged:lookup('revised',t)?.prior!==lookup('noise',t)?.prior,
    revisedDetail:lookup('revised',t)?.detail,noiseDetail:lookup('noise',t)?.detail,
  })))
}
