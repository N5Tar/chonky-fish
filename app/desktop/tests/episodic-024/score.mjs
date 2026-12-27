import assert from 'node:assert/strict'
import { score } from '../episodic-022/score.mjs'
import { arms,kinds } from './scenes.mjs'
import { plans,run } from './run.mjs'

const rows=await run()
assert.equal(rows.size,plans.length,'Incomplete model cache')
const results=plans.map(p=>{
  const row=rows.get(p.job.id)
  let reply
  try {reply=JSON.parse(row.reply)} catch {}
  const r=score(p,row)
  return {...r,proposal:reply?.operation,line:reply?.line,place:reply?.place,
    stale:reply?.line===701,wrongLine:r.decision && reply?.line!==p.scene.proofLine}
})
console.table(arms.flatMap(arm=>['all',...kinds].map(kind=>{
  const part=results.filter(r=>r.arm===arm && (kind==='all' || r.kind===kind))
  const n=key=>part.filter(r=>r[key]).length
  const times=part.map(r=>r.ms).sort((a,b)=>a-b)
  const mid=times.length/2
  return {arm,kind,n:part.length,decision:n('decision'),pass:n('pass'),wrongChange:n('wrongChange'),
    missed:n('missed'),wrongLine:n('wrongLine'),stale:n('stale'),medianMs:(times[mid-1]+times[mid])/2}
})))
for (const [left,right] of [['base','neutral'],['base','conflict'],['neutral','conflict']]) {
  const pairs=results.filter(r=>r.arm===left).map(a=>[a,results.find(b=>b.arm===right && b.id===a.id)])
  console.log(left,'to',right,'lost',pairs.filter(([a,b])=>a.pass && !b.pass).map(([a])=>a.id),
    'gained',pairs.filter(([a,b])=>!a.pass && b.pass).map(([a])=>a.id))
}
for (const r of results) if (!r.pass) console.log(JSON.stringify(r))
