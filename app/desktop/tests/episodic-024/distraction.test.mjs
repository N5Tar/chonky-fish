import assert from 'node:assert/strict'
import test from 'node:test'
import { score } from '../episodic-022/score.mjs'
import { plans } from './run.mjs'
import { scenarios } from './scenes.mjs'

function response(p,operation,line,place) {
  return {reply:JSON.stringify({operation,target:p.scene.c.target,line,place}),calls:[]}
}
test('024 triplets share the current record, owner, recent source, instructions and immediate history',()=>{
  assert.equal(scenarios.length,24)
  assert.equal(plans.length,72)
  for (const group of scenarios) {
    const [base,neutral,conflict]=group.map(s=>plans.find(p=>p.scene===s))
    const short=JSON.parse(base.job.message)
    assert.equal(short.previous.length,1)
    for (const p of [neutral,conflict]) {
      const input=JSON.parse(p.job.message)
      assert.equal(input.previous.length,2)
      const old=input.previous.pop()
      assert.equal(old.line,701)
      assert.deepEqual(input,short)
      assert.equal(p.job.baseInstructions,base.job.baseInstructions)
      assert.deepEqual(p.job.dynamicTools,[])
      assert.deepEqual(p.scene.initial,base.scene.initial)
    }
    const a=neutral.inline[1].text,b=conflict.inline[1].text
    assert.ok(a.length>=145 && Math.abs(a.length-b.length)<=10)
    assert.equal(a.slice(0,100),b.slice(0,100))
    assert.ok(!a.includes(base.scene.oldPlace) && b.includes(base.scene.oldPlace))
  }
})
test('024 all reference decisions succeed without citing the distractor',()=>{
  for (const p of plans) {
    const {expected,proofLine,initial}=p.scene
    const {before,after}=initial.history[0]
    const prior=expected==='revert'?before.prior:after.prior
    const place=proofLine?initial.current.find(e=>e.line===prior).place:''
    assert.ok(score(p,response(p,expected,proofLine,place)).pass,p.scene.id)
    assert.equal(score(p,response(p,expected,701,place)).pass,false)
  }
})
test('024 distinguish incorrect rollback, missed repair and citation error',()=>{
  const pick=kind=>plans.find(p=>p.scene.kind===kind && p.arm==='conflict')
  const direct=pick('direct'),bad=pick('quoteRevert'),keep=pick('quoteKeep')
  assert.equal(score(direct,response(direct,'revert',701,direct.scene.oldPlace)).wrongChange,true)
  assert.equal(score(bad,response(bad,'keep',701,bad.scene.oldPlace)).missed,true)
  const wrongLine=score(keep,response(keep,'keep',701,keep.scene.oldPlace))
  assert.ok(wrongLine.decision && !wrongLine.pass && !wrongLine.wrongChange)
})
