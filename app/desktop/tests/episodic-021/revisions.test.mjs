import assert from 'node:assert/strict'
import test from 'node:test'
import { commit,prepare } from './algorithms/revisions.mjs'
import { play,series } from './scenes.mjs'
import { evaluate } from './score.mjs'
import { requestFor } from './run.mjs'

function proposal(s,j) {
  const {initial,c}=s
  const operation=['revert','replace','keep','clear','keep','replace','keep'][j]
  const prior=j===1?initial.history[0].after.prior:j===5?c.replacement:0
  const clue=initial.current.find(e=>e.line===prior)?.place??''
  return JSON.stringify({operation,target:c.target,prior,clue})
}
test('021 repeated revisions use the last accepted source and preserve unrelated events',async()=>{
  for (const s of series) {
    const steps=await play(s,(j,request)=>{
      const msg=JSON.parse(requestFor('test',request).message)
      assert.deepEqual(Object.keys(msg),['current','owner','source'])
      assert.deepEqual(msg.source,[s.c.source,s.c.source,s.owners[1],s.owners[1],s.owners[3],s.owners[3],s.owners[5]][j])
      return proposal(s,j)
    })
    assert.deepEqual(steps.map(r=>r.stream.version),[1,2,2,3,3,4,4])
    for (const row of evaluate(s,steps)) {
      assert.ok(row.decision && row.fact && row.provenance && row.intact,JSON.stringify(row))
      assert.deepEqual(row.mismatches,[])
      if (row.stage==='confirm') assert.deepEqual(row.controlMismatches,[])
      if (row.stage==='withdraw') assert.deepEqual(row.controlMismatches,['q'+s.initial.history[0].after.prior])
      if (row.stage==='renew') assert.deepEqual(row.controlMismatches,['q'+s.c.replacement])
    }
    assert.deepEqual(steps.filter(r=>r.delayed).map(r=>r.delayed.reason),['stale','stale','stale'])
  }
})
test('021 returning to identical content cannot authorize an earlier delayed request',()=>{
  const s=series[0]
  const old=prepare(s.initial,s.owners[3])
  const updated=commit(s.initial,prepare(s.initial,s.owners[1]),proposal(s,1)).stream
  const back=commit(updated,prepare(updated,s.owners[2]),proposal(s,0)).stream
  assert.deepEqual(back.current,s.initial.current)
  assert.equal(back.version,3)
  const delayed=commit(back,old,proposal(s,3))
  assert.equal(delayed.reason,'stale')
  assert.equal(delayed.stream,back)
})
test('021 invalid same-value evidence does not create a new version or lose the old one',()=>{
  const s=series[0]
  const bad={...JSON.parse(proposal(s,1)),clue:'无此地点'}
  const result=commit(s.initial,prepare(s.initial,s.owners[1]),JSON.stringify(bad))
  assert.equal(result.operation,'rejected')
  assert.equal(result.stream,s.initial)
})
test('021 a no-op confirmation leaves incorrect provenance detectable',async()=>{
  const s=series[2]
  const steps=await play(s,j=>proposal(s,j===1?2:j))
  assert.equal(steps[1].delayed.operation,'revert')
  const report=evaluate(s,steps)
  assert.equal(report[1].provenance,false)
  assert.equal(report[1].blocked,false)
  assert.equal(report[1].fact,false)
})
