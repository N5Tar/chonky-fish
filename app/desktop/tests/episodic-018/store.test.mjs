import assert from 'node:assert/strict'
import { test } from 'node:test'
import { messages } from './scenes.mjs'
import { probes,reference } from './criteria.mjs'
import { apply } from './algorithms/store.mjs'
import { activeEvents } from './algorithms/active.mjs'
import { createReader, instructions, validateSnapshot, validateWrite } from './run.mjs'

const output=(events=[],updates=[])=>JSON.stringify({events,updates})
const event=(line,detail='',prior=0,clue='')=>{
  const {topic,action,place,person,date}=reference.find(r=>r.line===line)
  return {line,topic,action,place,person,date,detail,prior,clue}
}
const initial=apply([],messages[0][0],output([event(111,'红色'),event(113,'蓝色')])).state
const before=apply(initial,messages[0][1],output([event(121,'',111,'松滩')])).state

test('018 writer is distinct from chat and unusable output stops the experiment before queries',()=>{
  assert.match(instructions.write,/JSON/)
  assert.notEqual(instructions.write,instructions.recall)
  assert.throws(()=>validateWrite([],messages[0][0],'主人，我都记好啦！'),/Invalid writer/)
  assert.throws(()=>validateWrite([],messages[0][0],'{}'),/Invalid writer/)
  assert.throws(()=>validateSnapshot([]),/Recall skipped/)
  assert.throws(()=>validateSnapshot(initial),/Recall skipped/)
  assert.doesNotThrow(()=>validateSnapshot(before))
})

test('018 both reference snapshots are searchable with grounded queries',t=>{
  for (const phase of ['before','after']) {
    const reader=createReader(reference.map(e=>({...e,prior:e[phase]??0})))
    t.after(reader.close)
    for (const q of probes) {
      const e=reference.find(n=>n.line===q.source)
      const args={subject:e.topic,terms:[e.topic],action:e.action==='丢失'?'找回':'修好',
        time:[],place:'',modifiers:[e.place],field:'人物'}
      const {records}=reader.handle({message:q.question},args)
      assert.equal(records[0]?.id,q[phase]?'e'+q.line:undefined,q.id)
    }
  }
})

test('018 messages, event sources and reference answers are distinct',()=>{
  const all=messages.flat(2)
  assert.equal(new Set(all.map(m=>m.line)).size,36)
  assert.equal(reference.length,24)
  assert.equal(probes.length,16)
  for (const r of reference) {
    const m=all.find(m=>m.line===r.line)
    assert.ok(m.text.includes(r.place) && m.text.includes(r.topic) && m.text.includes(r.person))
    assert.equal(m.date,r.date)
  }
  assert.equal(probes.filter(q=>q.before).length,4)
  assert.equal(probes.filter(q=>q.after).length,6)
})
test('018 unquoted evidence, guesses and wrong dates never create a validated link',()=>{
  const bad=apply(initial,messages[0][1],output([event(121,'',113,'沙洲'),{...event(123),date:'2025-03-01'}]))
  assert.deepEqual(bad.rejected,['link-121','event-123'])
  assert.equal(bad.state.at(-1).prior,0)
  assert.equal(bad.state.length,3)
  assert.deepEqual(apply(initial,[], 'broken json').rejected,['json'])
})
test('018 changing an edge removes its stale answer and does not leak old text',()=>{
  assert.equal(before.at(-1).prior,111)
  const changed=apply(before,messages[0][2],output([],[{line:131,target:121,prior:113,clue:'沙洲'}]))
  assert.deepEqual(changed.rejected,[])
  assert.equal(changed.state.at(-1).prior,113)
  const reader=createReader(changed.state)
  try {
    const ask=place=>reader.handle({message:place+'丢的风筝，后来是谁帮我找回来的？'},
      {subject:'风筝',terms:['风筝'],time:[],place:'',action:'找回',field:'人物',modifiers:[place]}).records
    assert.deepEqual(ask('松滩'),[])
    const records=ask('沙洲')
    assert.equal(records[0].context.prior.place,'沙洲')
    assert.match(records[0].text,/阿达/)
    assert.ok(!JSON.stringify(records).includes('松滩'))
  } finally {reader.close()}
})
test('018 withdrawing the relationship preserves the later fact',()=>{
  const batch=messages[2]
  const origin=apply([],batch[0],output([event(312,'绿色'),event(313,'黄色')])).state
  const linked=apply(origin,batch[1],output([event(321,'绿色',312,'绿色')])).state
  assert.equal(linked.at(-1).prior,312)
  const state=apply(linked,batch[2],output([],[{line:331,target:321,prior:0,clue:''}])).state
  assert.equal(state.at(-1).prior,0)
  assert.equal(state.at(-1).person,'小安')
  assert.equal(activeEvents(state).at(-1).detail,'')
  assert.equal(activeEvents(state)[0].detail,'绿色')
  assert.equal(activeEvents(linked).at(-1).detail,'绿色')
})
test('018 reassignment drops a conflicting detail without mutating archived proposals',()=>{
  const events=[...initial,{...before.at(-1),detail:'红色',prior:113,basis:131}]
  const active=activeEvents(events)
  assert.equal(active.at(-1).detail,'')
  assert.equal(active.at(-1).prior,113)
  assert.equal(events.at(-1).detail,'红色')
  assert.deepEqual(activeEvents(active),active)
})
