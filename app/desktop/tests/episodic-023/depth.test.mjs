import assert from 'node:assert/strict'
import test from 'node:test'
import { scenes } from '../episodic-022/scenes.mjs'
import { accessible } from '../episodic-022/algorithms/history.mjs'
import { open } from '../episodic-022/run.mjs'
import { score } from '../episodic-022/score.mjs'
import { plans,arms } from './run.mjs'

test('023 fresh triplets use all six orders, balanced positions and identical reachable evidence',()=>{
  const orders=new Map()
  assert.equal(plans.length,72)
  for (const scene of scenes) {
    const batch=plans.filter(p=>p.scene===scene)
    assert.deepEqual(batch.map(p=>p.arm).sort(),arms.slice().sort())
    const order=batch.map(p=>p.arm).join('/')
    orders.set(order,(orders.get(order)??0)+1)
    for (const p of batch) {
      const message=JSON.parse(p.job.message)
      assert.equal(p.job.baseInstructions,batch[0].job.baseInstructions)
      assert.deepEqual(message,{...scene.request.input,previous:p.inline})
      assert.deepEqual([...p.inline,...p.available],accessible(scene))
      assert.ok(p.inline.length+p.available.length<=2)
      assert.doesNotMatch(JSON.stringify([p.job,p.available]),/不可读的旧记录|超出范围的旧记录/)
    }
  }
  assert.deepEqual([...orders.values()],[4,4,4,4,4,4])
})

test('023 hybrid continues from the supplied line and cannot re-read or skip versions',()=>{
  for (const p of plans.filter(p=>p.arm==='hybrid')) {
    const {source}=p.scene.request.input
    assert.deepEqual(open(p)({from:source.line}).records,[])
    if (!p.inline.length) continue
    const read=open(p)
    assert.deepEqual(read({from:p.inline[0].line}).records,p.available)
    assert.deepEqual(read({from:p.available[0]?.line??source.line}).records,[])
  }
})

test('023 every arm can resolve all reference decisions with the same evidence gate',()=>{
  for (const p of plans) {
    const {initial,expected,kind}=p.scene
    const {before,after}=initial.history[0]
    const prior=expected==='revert'?before.prior:after.prior
    const line=kind==='direct'?703:kind==='blocked'?0:701
    const place=line?initial.current.find(e=>e.line===prior).place:''
    const reply=JSON.stringify({operation:expected,target:initial.target,line,place})
    const read=open(p)
    const calls=[]
    let cursor=p.inline.at(-1)??p.scene.request.input.source
    if (p.job.dynamicTools.length && line!==703) {
      while (p.inline.length+calls.length<2 && cursor && cursor.line!==line) {
        const {trace}=read({from:cursor.line})
        calls.push(trace)
        cursor=trace.visible[0]
      }
    }
    assert.ok(score(p,{reply,calls}).pass,p.arm+' '+p.scene.id)
    if (p.available.length && kind.startsWith('two')) assert.equal(score(p,{reply,calls:[]}).pass,false)
  }
})
