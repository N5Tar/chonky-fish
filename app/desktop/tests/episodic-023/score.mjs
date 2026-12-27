import assert from 'node:assert/strict'
import { score } from '../episodic-022/score.mjs'
import { arms,plans,run } from './run.mjs'

const rows=await run()
assert.equal(rows.size,plans.length,'Incomplete model cache')
const results=plans.map(p=>{
  const row=rows.get(p.job.id)
  const shown=[...p.inline,...row.calls.flatMap(c=>c.visible)]
  return {...score(p,row),characters:shown.reduce((total,m)=>total+[...m.text].length,0)}
})
function median(numbers) {
  const a=numbers.slice().sort((x,y)=>x-y)
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2
}
console.table(arms.flatMap(arm=>['all','one','two','direct','blocked'].map(group=>{
  const part=results.filter(r=>r.arm===arm && (group==='all' || r.kind.startsWith(group)))
  const sum=k=>part.reduce((s,r)=>s+Number(r[k]),0)
  const times=part.map(r=>r.ms).sort((a,b)=>a-b)
  return {arm,group,n:part.length,pass:sum('pass'),missed:sum('missed'),wrong:sum('wrongChange'),
    calls:sum('calls'),read:sum('read'),chars:sum('characters'),medianMs:median(times),
    p90Ms:times[Math.ceil(times.length*0.9)-1]}
})))
console.table([['inline2','tool'],['hybrid','tool'],['inline2','hybrid']].map(([arm,other])=>{
  const diff=results.filter(r=>r.arm===arm).map(r=>results.find(t=>t.arm===other && t.id===r.id).ms-r.ms)
  return {arm,other,n:diff.length,faster:diff.filter(x=>x>0).length,medianSavedMs:median(diff)}
}))
for (const r of results.filter(r=>!r.pass)) console.log(r)
