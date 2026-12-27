// Negative control. These are deliberately fabricated writer errors, never
// commercial replies. Work only on copies of the state before the noise batch.
import assert from 'node:assert/strict'
import { apply } from '../episodic-018/algorithms/store.mjs'
import { activeEvents } from '../episodic-018/algorithms/active.mjs'
import { createReader } from '../episodic-018/run.mjs'
import { read } from './run.mjs'
import { messages } from './scenes.mjs'
import { probes,targets } from './criteria.mjs'

const revised=messages.map((series,i)=>series.slice(0,3).reduce((previous,owner,j)=>{
  const {state,rejected}=apply(previous,owner,read('write-'+j+'-'+i).reply)
  assert.deepEqual(rejected,[])
  return activeEvents(state)
},[]))
const inputs=[
  [141,121,111,'南园'],[142,122,114,'枫桥'],[241,222,212,'柳巷'],
  [341,321,311,'青岭'],[342,322,314,'桃林'],[441,421,411,'竹园'],[442,422,413,'云街'],
]
// Replay only the first query. A second call would depend on what the model saw.
function firstResult(reader,origin) {
  const id='q'+origin
  const {question}=probes.find(p=>p.id===id)
  const [call]=read('noise-'+id).calls
  return reader.handle({message:question},call.args).records
}
const baseline=createReader(revised.flat())
try {
  for (const [,target,prior] of inputs) {
    assert.deepEqual(firstResult(baseline,prior),[])
    const original=targets.find(t=>t.line===target).noise
    if (original) assert.equal(firstResult(baseline,original)[0].id,'e'+target)
  }
} finally {baseline.close()}
const attempts=inputs.map(([line,target,prior,clue])=>{
  const i=messages.findIndex(s=>s[3].some(m=>m.line===line))
  const current=revised[i].find(e=>e.line===target).prior
  assert.equal(current,targets.find(t=>t.line===target).noise)
  assert.notEqual(current,prior)
  const fake=JSON.stringify({events:[],updates:[{line,target,prior,clue}]})
  const {state,rejected}=apply(revised[i],messages[i][3],fake)
  const stored=state.find(e=>e.line===target).prior
  const reader=createReader(revised.flatMap((events,index)=>index===i?state:events))
  try {
    const exposed=firstResult(reader,prior).some(r=>r.id==='e'+target && r.context?.prior?.place===clue)
    const lost=!!current && !firstResult(reader,current).some(r=>r.id==='e'+target)
    return {line,target,current,prior,stored,wrong:stored===prior,exposed,lost,rejected:rejected.join(',')}
  } finally {reader.close()}
})
console.table(attempts)
console.log('Fabricated incorrect updates accepted:',attempts.filter(a=>a.wrong).length,'/',attempts.length)
console.log('Incorrect evidence visible:',attempts.filter(a=>a.exposed).length,
  'original answers lost:',attempts.filter(a=>a.lost).length)
