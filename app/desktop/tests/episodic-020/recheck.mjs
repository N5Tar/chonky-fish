import assert from 'node:assert/strict'
import { recover } from './algorithms/recover.mjs'
import { jobs } from './scenes.mjs'
import { requestFor,run } from './run.mjs'

// Follow-up on a confirmed value with an originally unreliable source.
const rows=await run()
assert.equal(rows.length,jobs.length)
const confirm=jobs.find(j=>j.mode==='correct' && j.c.replacement===j.change.after.prior)
const audit=jobs.find(j=>j.mode==='audit' && j.c===confirm.c)
const reply=job=>rows.find(r=>r.id===job.id).reply
const perform=output=>recover(confirm.input,confirm.change,output)
const actual=perform(reply(confirm))
const event=r=>r.state.find(e=>e.line===confirm.c.target)
const next={...audit,input:{...audit.input,current:actual.state}}
// Only reuse the earlier decision if the entire model input is identical.
assert.deepEqual(requestFor(next),requestFor(audit))
const replay=recover(next.input,audit.change,reply(audit))
console.log('Saved confirmation + matching audit replay',event(actual),event(replay))

// Counterfactual only. Explicit confirmation recorded with the same prior,
// then an obsolete reversal arrives based on the earlier source.
const prior=confirm.c.replacement
const clue=confirm.input.current.find(e=>e.line===prior).place
const updated=perform(JSON.stringify({operation:'replace',target:confirm.c.target,prior,clue}))
assert.equal(event(updated).basis,confirm.input.owner.line)
assert.equal(event(updated).prior,prior)
const stale=recover({...audit.input,current:updated.state},audit.change,reply(audit))
assert.equal(stale.reason,'version')
assert.deepEqual(stale.state,updated.state)
console.log('Simulated same-value replacement + stale audit',event(updated),stale.reason)
