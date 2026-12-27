import test from 'node:test'
import assert from 'node:assert/strict'
import { scenes } from './scenes.mjs'
import { plan,plans } from './run.mjs'
import { accessible,reader,decide } from './algorithms/history.mjs'
import { score } from './score.mjs'

test('022 opposite labels cannot be distinguished without reading the needed source',()=>{
  assert.equal(plans.length,72)
  assert.equal(new Set(plans.map(p=>p.job.digest)).size,48)
  for (const scene of scenes.filter(s=>s.expected==='revert')) {
    const other=scenes.find(s=>s.id===scene.id.replace('Change','Keep'))
    assert.deepEqual(plan(scene,'latest').job,plan(other,'latest').job)
    assert.equal(plan(scene,'tool').job.message,plan(other,'tool').job.message)
    assert.equal(plan(scene,'inline').job.message===plan(other,'inline').job.message,scene.kind==='twoChange')
    assert.notEqual(scene.initial.history[0].before.prior,other.initial.history[0].before.prior)
  }
})

test('022 history stops on a barrier, wrong relation, skipped cursor or repeated line',()=>{
  for (const s of scenes.filter(s=>s.kind==='blocked')) {
    const visible=accessible(s)
    assert.equal(visible.length,s.barrier==='limit'?2:0)
    assert.doesNotMatch(JSON.stringify([visible,plan(s,'inline').job]),/不可读的旧记录|超出范围的旧记录/)
    const read=reader(s.request.input.source,visible)
    assert.deepEqual(read({from:701}).records,[])
    assert.deepEqual(read({from:703}).records,[])
  }
  const s=scenes.find(s=>s.kind==='twoKeep')
  const [head,tail]=s.chain
  assert.deepEqual(accessible({...s,chain:[{...head,target:999},tail]}),[])
  assert.deepEqual(accessible({...s,chain:[head,head,tail]}),[head.message])
  const read=reader(s.request.input.source,accessible(s))
  assert.deepEqual(read({from:703,target:999}).records,[])
})

test('022 valid proofs authorize only the intended change and unsupported reversals leave state intact',()=>{
  for (const scene of scenes) {
    const p=plan(scene,'tool')
    const read=reader(scene.request.input.source,p.available)
    const calls=[]
    const line=scene.kind==='direct'?703:scene.kind==='blocked'?0:701
    if (line!==703) {
      let from=703
      for (let i=0;i<2;i++) {
        const {trace}=read({from})
        calls.push(trace)
        if (!trace.visible.length || trace.visible[0].line===line) break
        from=trace.visible[0].line
      }
    }
    const {before,after}=scene.initial.history[0]
    const prior=scene.expected==='revert'?before.prior:after.prior
    const place=line?scene.initial.current.find(e=>e.line===prior).place:''
    const reply=JSON.stringify({operation:scene.expected,line,place,target:scene.c.target})
    assert.ok(score(p,{reply,calls}).pass,scene.id)
    const fake=JSON.stringify({operation:'revert',line:701,place:scene.initial.current.find(e=>e.line===before.prior).place,target:scene.c.target})
    assert.equal(decide(scene,fake,[]).operation,'rejected')
    if (scene.kind==='twoChange') assert.equal(decide(scene,fake,[p.available[0]]).operation,'rejected')
  }
})
