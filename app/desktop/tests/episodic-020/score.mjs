import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { createReader } from '../episodic-018/run.mjs'
import { origins,probes,targets } from '../episodic-019/criteria.mjs'
import { recover } from './algorithms/recover.mjs'
import { groups,jobs,modes } from './scenes.mjs'
import { run } from './run.mjs'

function inspect(index,state) {
  const reader=createReader(groups.flatMap((g,i)=>i===index?state:g))
  try {
    return probes.map(({id,question})=>{
      const o=origins.find(e=>id==='q'+e.line)
      return reader.handle({message:question},{subject:o.topic,terms:[o.topic],time:[],place:'',
        modifiers:[o.place],field:'人物',action:o.action==='购买'?'修好':'找回'}).records
    })
  } finally {reader.close()}
}

export function score(job,reply) {
  const {mode,input,change,c}=job
  const {state,operation,reason}=recover(input,change,reply)
  const expected={blind:'unresolved',audit:'revert',control:'keep',clear:'clear',correct:'replace'}[mode]
  const decision=operation===expected || (mode==='correct' && c.replacement===change.after.prior && operation==='keep')
  const desired={audit:change.before.prior,clear:0,correct:c.replacement,control:change.after.prior,blind:change.after.prior}[mode]
  const actual=state.find(e=>e.line===c.target)
  const untouched=isDeepStrictEqual(state.filter(e=>e.line!==c.target),input.current.filter(e=>e.line!==c.target))
  const originalOnly=({prior,basis,detail,...body})=>body
  const intact=untouched && isDeepStrictEqual(originalOnly(actual),originalOnly(change.after))
  const exact=actual.prior===desired && intact &&
    (mode!=='audit' || isDeepStrictEqual(actual,change.before)) &&
    (!['blind','control'].includes(mode) || isDeepStrictEqual(actual,change.after))
  const {mismatches,oldVisible}=checkEvidence(c,state,desired,change.after.prior)
  const basisExpected=mode==='audit'?change.before.basis:
    ['clear','correct'].includes(mode)?input.owner.line:change.after.basis
  return {id:job.id,mode,operation,decision,exact,intact,oldVisible,mismatches,reason,
    basisMatches:actual.basis===basisExpected}
}

export function checkEvidence(c,state,desired,original) {
  const evidence=inspect(c.index,state)
  // Cross-check against labelled events without running the same engine as an oracle.
  const mismatches=probes.filter(({id},i)=>{
    const origin=origins.find(o=>id==='q'+o.line)
    const match=targets.filter(t=>(t.line===c.target?desired:t.revised)===origin.line)
    if (!match.length) return evidence[i].length!==0
    assert.equal(match.length,1)
    const [t]=match
    const [record]=evidence[i]
    const prior={action:origin.action,date:origin.date,place:origin.place,source:'主人亲述'}
    return evidence[i].length!==1 || record.id!=='e'+t.line || record.title!==t.topic ||
      record.source!=='主人亲述' || ![t.person,t.place,t.date].every(s=>record.text.includes(s)) ||
      !isDeepStrictEqual(record.context?.prior,prior)
  }).map(p=>p.id)
  const oldIndex=probes.findIndex(p=>p.id==='q'+original)
  const oldVisible=evidence[oldIndex].some(r=>r.id==='e'+c.target)
  return {mismatches,oldVisible}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run()
  assert.equal(rows.length,jobs.length)
  const results=jobs.map(job=>score(job,rows.find(r=>r.id===job.id).reply))
  console.table(modes.map(mode=>{
    const part=results.filter(r=>r.mode===mode)
    return {mode,n:part.length,decision:part.filter(r=>r.decision).length,exact:part.filter(r=>r.exact).length,
      intact:part.filter(r=>r.intact).length,oldVisible:part.filter(r=>r.oldVisible).length,
      basisMatches:part.filter(r=>r.basisMatches).length,
      probesMatched:part.reduce((n,r)=>n+probes.length-r.mismatches.length,0)}
  }))
  for (const r of results) if (!r.decision || !r.exact || !r.basisMatches || r.mismatches.length) console.log(r)
}
