import assert from 'node:assert/strict'
import { probes } from '../episodic-019/criteria.mjs'
import { checkEvidence } from '../episodic-020/score.mjs'
import { decide } from '../episodic-022/algorithms/history.mjs'
import { plans,run } from './run.mjs'

// Supplementary readback. Do not alter the pre-registered decision score.
const rows=await run()
assert.equal(rows.size,plans.length)
let verified=0,uncertain=0,visible=0,withheld=0
for (const {scene,job,inline} of plans) {
  const {before,after}=scene.initial.history[0]
  const {stream,operation}=decide(scene,rows.get(job.id).reply,inline)
  assert.equal(operation,scene.expected,scene.id)
  const desired=operation==='revert'?before.prior:after.prior
  const actual=checkEvidence(scene.c,stream.current,desired,after.prior)
  assert.deepEqual(actual.mismatches,[],scene.id)
  if (operation!=='unresolved') {
    verified++
    continue
  }
  uncertain++
  visible+=Number(actual.oldVisible)
  // Counterfactual: omit only the disputed association from the reader's
  // projected index. Keep the source events and archived state unchanged.
  const projection=stream.current.map(e=>e.line===scene.c.target?{...e,prior:0}:e)
  const filtered=checkEvidence(scene.c,projection,0,after.prior)
  assert.deepEqual(filtered.mismatches,[],scene.id)
  assert.deepEqual(stream.current,scene.initial.current)
  withheld+=Number(!filtered.oldVisible)
}
console.log({verified,verifiedProbes:verified*probes.length,uncertain,visible,withheld,
  otherProbesPerPolicy:uncertain*(probes.length-1)})
