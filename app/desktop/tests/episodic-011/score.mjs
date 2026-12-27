// Offline only. Keep the A/B order fixed within the same two-turn conversation.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { existsSync,writeFileSync } from 'node:fs'
import { cases,stories } from './scenes.mjs'
import { goals,groups,slot } from './criteria.mjs'
import { createExperiment,materialize } from './index.mjs'
import { file,read,verify,jobs } from './run.mjs'
import { rebuild } from '../episodic-010/store.mjs'

const notes=materialize(stories,read('tags'))
const engine=createExperiment(notes)
const original=rebuild(notes)
const rows={}
for(const job of jobs(notes)) {
  const row=read(job.id)
  verify(job,row,engine)
  row.turns.forEach((turn,i)=>{
    const visible=job.message.slice(0,i+1).join(' ')
    for(const call of turn.calls) {
      assert.deepEqual(call.top,original.search(visible,call.query).map(r=>r.id))
    }
  })
  rows[job.id]=row.turns
}
engine.close()
original.close()

const arms=['top','tri']
if(!existsSync(file('order'))) {
  const order=Object.fromEntries(cases.map(c=>[c.id,randomInt(2)?arms:arms.slice().reverse()]))
  writeFileSync(file('order'),JSON.stringify(order),{flag:'wx'})
}
const order=read('order')
const report=process.argv.includes('--report')
const marks=report?read('marks'):{}
const stats=Object.fromEntries(groups.map(g=>[g,{n:0,top:0,tri:0,gain:0,loss:0}]))
const outcomes={}
const times={top:[],tri:[]}
const chains={top:0,tri:0}
for(const {id,turns} of cases) {
  const pair=order[id]
  assert.deepEqual(pair.slice().sort(),arms)
  if(report) assert.match(marks[id],turns.length===1?/^[01]{2}$/:/^[01]{4}$/,id)
  const both={top:true,tri:true}
  for(const [i,text] of turns.entries()) {
    const position=slot(id,i),group=groups[position]
    if(!report) {
      console.log(id+'.'+(i+1),text,'|',goals[id[0]][position])
      pair.forEach((arm,j)=>console.log('AB'[j],rows[id+'-'+arm][i].reply.replace(/\s+/g,' ')))
      continue
    }
    const s=stats[group]
    const score=arm=>Number(marks[id][i*2+pair.indexOf(arm)])
    s.n++
    s.gain+=Number(score('tri')>score('top'))
    s.loss+=Number(score('tri')<score('top'))
    for(const arm of arms) {
      const t=rows[id+'-'+arm][i]
      both[arm]&&=Boolean(score(arm))
      s[arm]+=score(arm)
      times[arm].push(t.ms)
      const x=outcomes[group+'-'+arm]??={used:0,calls:0,record:0,choices:0,empty:0}
      x.used+=Number(t.calls.length>0)
      x.calls+=t.calls.length
      for(const call of t.calls)x[call.kind]++
      console.log(id+'.'+(i+1),arm,score(arm),JSON.stringify(t.calls.map(c=>[c.query,c.reason,c.result])))
    }
  }
  if(report && turns.length===2)for(const arm of arms)chains[arm]+=Number(both[arm])
}
if(report) {
  console.table(stats)
  console.table(outcomes)
  console.log('both turns pass',chains)
  for(const arm of arms){
    const a=times[arm].sort((x,y)=>x-y)
    console.log(arm,'p50/p95 ms',...[.5,.95].map(q=>a[Math.ceil(a.length*q)-1]))
  }
  for(const r of notes) console.log(r.id,r.topic,r.terms.join('/'),JSON.stringify(r.facets),r.fields.join('/'))
}
