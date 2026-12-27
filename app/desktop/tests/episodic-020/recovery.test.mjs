import assert from 'node:assert/strict'
import test from 'node:test'
import { recover } from './algorithms/recover.mjs'
import { jobs,cases } from './scenes.mjs'
import { requestFor } from './run.mjs'
import { score } from './score.mjs'

const output=(operation,target,prior=0,clue='')=>JSON.stringify({operation,target,prior,clue})
test('paired inputs differ only by the source text and never reveal the rollback state',()=>{
  assert.equal(jobs.length,35)
  assert.equal(new Set(jobs.map(j=>requestFor(j).message)).size,35)
  for (const c of cases) {
    const [blind,audit,control]=jobs.filter(j=>j.c===c).map(j=>JSON.parse(requestFor(j).message))
    assert.deepEqual(Object.keys(blind),['current','owner','source'])
    assert.equal(blind.source,null)
    assert.notEqual(audit.source.text,control.source.text)
    assert.deepEqual({...audit,source:null},blind)
    assert.deepEqual({...control,source:null},blind)
    assert.deepEqual({...audit.source,text:''},{...control.source,text:''})
    assert.notEqual(c.previous.prior,c.current.find(e=>e.line===c.target).prior)
  }
})
test('reference decisions recover only the intended relation and pass all 14 probes per state',()=>{
  for (const job of jobs) {
    const {mode,c}=job
    const op={audit:'revert',control:'keep',blind:'unresolved',clear:'clear',correct:'replace'}[mode]
    const reply=op==='replace'?output(op,c.target,c.replacement,c.current.find(e=>e.line===c.replacement).place):output(op,c.target)
    const report=score(job,reply)
    assert.ok(report.exact && report.decision && report.intact,JSON.stringify(report))
    assert.deepEqual(report.mismatches,[])
    assert.equal(report.oldVisible,['blind','control'].includes(mode) || (mode==='correct' && c.replacement===job.change.after.prior))
  }
})
test('rollback requires a matching source, active version and existing origin',()=>{
  const {input,change,c}=jobs.find(j=>j.mode==='audit' && j.c.previous.prior)
  const reply=output('revert',c.target)
  for (const update of [{source:null},{source:{...input.source,text:'其他内容'}},
    {current:input.current.map(e=>e.line===c.target?{...e,basis:900}:e)},
    {current:input.current.filter(e=>e.line!==change.before.prior)}]) {
    const state={...input,...update}
    const r=recover(state,change,reply)
    assert.equal(r.operation,'rejected')
    assert.deepEqual(r.state,state.current)
  }
  const restored=recover(input,change,reply)
  assert.equal(recover({...input,current:restored.state},change,reply).operation,'rejected')
})
test('wrong guitar, missing clue and malformed proposal cannot remove an existing link',()=>{
  const {input,change}=jobs.find(j=>j.c.target===222 && j.mode==='clear')
  for (const text of ['老何修的吉他我不确定是哪把。','老何在东馆和西馆修的吉他我记不清了。']) {
    const r=recover({...input,owner:{...input.owner,text}},change,output('clear',222))
    assert.equal(r.reason,'ambiguous')
    assert.deepEqual(r.state,input.current)
  }
  for (const reply of [output('clear',221),output('replace',222,211,'琴街'),'invalid']) {
    const r=recover(input,change,reply)
    assert.equal(r.operation,'rejected')
    assert.deepEqual(r.state,input.current)
  }
})
