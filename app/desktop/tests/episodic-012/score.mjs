// Compare retrieval decisions separately from the fixed-evidence reply check. No model calls.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { all,answerIds } from './fixtures.mjs'
import { model,terms,read,present,save,expansion,catalog } from './shared.mjs'
import { arms,build } from './algorithms/search.mjs'
import { answerJobs,evaluate } from './evaluate.mjs'

const rows=evaluate(), jobs=answerJobs(rows)
const byId=new Map(jobs.map(j=>[j.id,j]))
const replies=new Map()
for(const j of jobs){
  const row=read(j.id)
  assert.equal(row.digest,j.digest)
  assert.equal(row.model,model)
  assert.ok(row.reply.trim() && !row.calls.length)
  replies.set(j.id,row.reply)
}
assert.equal(jobs.flatMap(j=>j.conditions).length,answerIds.size*arms.length)
if(!present('order')){
  const order=[...byId.keys()]
  for(let i=order.length-1;i>0;i--){
    const j=randomInt(i+1)
    ;[order[i],order[j]]=[order[j],order[i]]
  }
  save('order',order)
}
const order=read('order')
assert.deepEqual(order.slice().sort(),[...byId.keys()].sort())
const report=process.argv.includes('--report')
const marks=report?read('marks'):{}
const passes=new Map()
for(const [i,id] of order.entries()){
  const j=byId.get(id)
  const key='q'+(i+1)
  const q=all.find(q=>q.message===j.message)
  if(!report) console.log(key,q.message,'|',q.goal,'\n ',replies.get(id).replace(/\s+/g,' '))
  else{
    assert.ok([0,1].includes(marks[key]),key)
    for(const [qid,arm] of j.conditions) passes.set(qid+arm,marks[key])
  }
}
if(!report)process.exit(0)
function table(data,pass) {
  const stats={}
  for(const r of data){
    const group=r.group==='regression'?(r.target?'oldPositive':'oldNegative'):r.group
    const s=stats[group]??={n:0,A:0,B:0,C:0,D:0}
    s.n+=Number(r.arm==='A')
    s[r.arm]+=Number(pass(r))
  }
  console.table(stats)
}
console.log('retrieval pass')
table(rows,r=>r.pass)
console.log('reply pass',jobs.length,'distinct inputs')
table(rows.filter(r=>answerIds.has(r.id)),r=>passes.get(r.id+r.arm))
const vectors=read('vectors')
for(const q of all){
  const picks=rows.filter(r=>r.id===q.id)
  assert.deepEqual(picks.map(p=>p.arm),arms)
  if(picks.every(p=>p.pass)&&!answerIds.has(q.id))continue
  console.log(q.id,q.message,terms(q).join(','),vectors.rows[q.id].scores.map(([n,s])=>n+' '+s.toFixed(3)).join(' / '),
    picks.map(p=>p.found===null?'-':Array.isArray(p.found)?p.found.join('+'):p.found).join(' | '),
    answerIds.has(q.id)?arms.map(a=>passes.get(q.id+a)).join(''):'')
}
const fresh=rows.filter(r=>r.group!=='regression')
for(const arm of arms){
  const subset=fresh.filter(r=>r.arm===arm)
  console.log(arm,'pass / wrong nonempty / empty failure',subset.filter(r=>r.pass).length,
    subset.filter(r=>!r.pass&&r.found!==null).length,subset.filter(r=>!r.pass&&r.found===null).length)
}
for(const [x,y] of [['A','C'],['B','D'],['A','B']]){
  const original=fresh.filter(r=>r.arm===x)
  const other=fresh.filter(r=>r.arm===y)
  const delta=original.map((r,i)=>Number(other[i].pass)-Number(r.pass))
  console.log(x+'->'+y,'gain',delta.filter(d=>d>0).length,'loss',delta.filter(d=>d<0).length)
}
const engine=build(catalog)
const dictionary=new Set(catalog.flatMap(n=>n.terms))
const originalB=rows.filter(r=>r.arm==='B')
const equal=(x,y)=>JSON.stringify(x)===JSON.stringify(y)
const changed=[]
for(const r of originalB){
  const whole=terms(r).filter(t=>dictionary.has(t))
  const alt=engine.search(r.message,whole,[],'B')
  if(!equal(r.records,alt.records))changed.push(r.id)
}
console.log('post-hoc whole expansion term filter, changed vs B',changed)
for(const cutoff of [0.45,0.50,0.55,0.60,0.65]){
  for(const arm of ['C','D']){
    const counts={direct:0,variant:0,different:0,ambiguous:0}
    const delta=[]
    let wrong=0
    for(const q of originalB){
      const p=engine.search(q.message,terms(q),vectors.rows[q.id].scores,arm,cutoff)
      if(!equal(q.records,p.records))delta.push(q.id)
      if(q.group==='regression')continue
      const found=p.records[0]?.id??p.records[0]?.values??null
      counts[q.group]+=Number(equal(found,q.target))
      wrong+=Number(found!==null&&!equal(found,q.target))
    }
    console.log('sensitivity',arm,cutoff,counts,'wrong nonempty',wrong,
      arm==='D'?['changed vs B, including regression',delta]:'')
  }
}
engine.close()
for(const [label,t] of [['GPT',all.map(q=>read(expansion(q).id).ms)],['BGE',Object.values(vectors.rows).map(v=>v.ms)]]){
  t.sort((a,b)=>a-b)
  console.log(label,'median/p95 ms',(t[26]+t[27])/2,t[Math.ceil(t.length*.95)-1])
}
console.log('vector load + concept encoding ms',vectors.setupMs)
