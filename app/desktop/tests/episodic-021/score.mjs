import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { probes } from '../episodic-019/criteria.mjs'
import { checkEvidence } from '../episodic-020/score.mjs'
import { recover } from '../episodic-020/algorithms/recover.mjs'
import { series,stages } from './scenes.mjs'
import { run } from './run.mjs'

export function evaluate(scenario,steps) {
  const {c,initial,owners}=scenario
  const old=initial.history[0].after
  assert.equal(steps.length,stages.length)
  const others=records=>records.filter(e=>e.line!==c.target)
  const body=({prior,basis,detail,...rest})=>rest
  return steps.map(({result,stream,delayed},j)=>{
    // Evaluate the pending audit on its original snapshot only.
    const state=j===0?result.stream:stream
    const {current,history}=state
    const target=current.find(e=>e.line===c.target)
    const expectedOp=['revert','replace','keep','clear','keep','replace','keep'][j]
    const desired=[c.previous.prior,old.prior,old.prior,0,0,c.replacement,c.replacement][j]
    const source=owners[[null,1,1,3,3,5,5][j]]
    const basis=j===0?c.previous.basis:source.line
    const provenance=target.basis===basis && (j===0?isDeepStrictEqual(target,c.previous):
      isDeepStrictEqual(history.at(-1)?.source,source) && isDeepStrictEqual(history.at(-1)?.after,target))
    const intact=isDeepStrictEqual(others(current),others(initial.current)) &&
      isDeepStrictEqual(body(target),body(old)) && (j!==3 && j!==4 || target.detail==='')
    const {mismatches}=checkEvidence(c,current,desired,old.prior)
    const row={target:c.target,stage:stages[j],op:result.operation,decision:result.operation===expectedOp,
      fact:target.prior===desired,provenance,intact,mismatches}
    if (delayed) {
      row.blocked=delayed.reason==='stale' && delayed.stream===result.stream
      // Same saved proposal without the new version check. The old revert
      // already has a snapshot guard, while clear and replace do not.
      const pending=steps[({1:0,3:1,5:3})[j]]
      const control=recover({...pending.request.input,current:result.stream.current},
        result.stream.history.at(-1),pending.reply)
      row.changedWithoutGuard=!isDeepStrictEqual(control.state,result.stream.current)
      row.controlMismatches=checkEvidence(c,control.state,desired,old.prior).mismatches
    }
    return row
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const data=await run()
  const rows=data.flatMap((steps,i)=>evaluate(series[i],steps))
  console.table(stages.map(stage=>{
    const part=rows.filter(r=>r.stage===stage)
    const count=k=>part.filter(r=>r[k]).length
    return {stage,n:part.length,operation:count('decision'),fact:count('fact'),source:count('provenance'),
      intact:count('intact'),blocked:count('blocked'),changedWithoutGuard:count('changedWithoutGuard'),
      probesMatched:part.reduce((n,r)=>n+probes.length-r.mismatches.length,0)}
  }))
  const delayed=rows.filter(r=>r.controlMismatches)
  console.log('All probes',rows.length*probes.length,'mismatches',rows.flatMap(r=>r.mismatches).length)
  console.log('Delayed subset',delayed.length*probes.length,'mismatches with guard',
    delayed.flatMap(r=>r.mismatches).length,'without guard',delayed.flatMap(r=>r.controlMismatches).length)
  for (const r of rows) if (!r.decision || !r.fact || !r.provenance || !r.intact || r.blocked===false || r.mismatches.length) console.log(r)
}
