// Post-hoc diagnostic. Mutate only in-memory copies, never the saved experiment.
import assert from 'node:assert/strict'
import { data, jobs, read, verify } from './run.mjs'
import { createRelations } from './algorithms/relations.mjs'

const original = createRelations(data)
const totals = {}
function check(mode,changes,job,index,call) {
  const engine = createRelations({...data,...changes})
  try {
    const {records} = engine.handle(job,call.args,index)
    assert.deepEqual(records,[],[mode,job.id,index+1].join(' '))
    totals[mode]=(totals[mode]??0)+1
  } finally {engine.close()}
}
try {
  for (const job of jobs.filter(j=>j.arm==='linked')) {
    const row = read(job.id)
    verify(original,job,row)
    row.turns.forEach((turn,index)=>{
      const call = turn.calls[0]
      if (!call?.route || typeof call.found!=='string') return
      const target = call.found
      if (call.route==='part') {
        const parts = data.parts.map(p=>({...p,evidence:p.evidence.filter(id=>id!==target)}))
        check('removePartEvidence',{parts},job,index,call)
      } else {
        const edge = data.links.find(e=>e.confirmed && e.to===target)
        assert.ok(edge)
        const links = data.links.map(e=>e===edge?{...e,confirmed:false}:e)
        check('unconfirmLink',{links},job,index,call)
        check('removeSource',{catalog:data.catalog.filter(r=>r.id!==edge.from)},job,index,call)
      }
      check('removeTarget',{catalog:data.catalog.filter(r=>r.id!==target)},job,index,call)
    })
  }
} finally {original.close()}
assert.deepEqual(totals,{removePartEvidence:4,unconfirmLink:8,removeSource:8,removeTarget:12})
console.log('returned empty after withdrawal',totals)
