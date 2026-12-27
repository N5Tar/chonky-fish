import assert from 'node:assert/strict'
import test from 'node:test'
import { createReader } from '../episodic-018/run.mjs'
import { apply } from '../episodic-018/algorithms/store.mjs'
import { activeEvents } from '../episodic-018/algorithms/active.mjs'
import { messages,phases } from './scenes.mjs'
import { expected,origins,targets,probes,tested } from './criteria.mjs'

test('019 owner records and reference links are consistent across five batches',()=>{
  const all=messages.flat(2)
  assert.equal(new Set(all.map(m=>m.line)).size,all.length)
  assert.equal(messages.length,4)
  assert.ok(messages.every(series=>series.length===phases.length))
  assert.equal(origins.length,14)
  assert.equal(targets.length,8)
  for (const e of expected('initial')) {
    const m=all.find(m=>m.line===e.line)
    assert.equal(m.date,e.date)
    assert.ok(['今天',e.person,e.topic,e.place].every(word=>m.text.includes(word)))
  }
  assert.deepEqual(phases.slice(1).map(p=>targets.filter(t=>t[p]).length),[6,4,4,7])
  for (const e of targets) assert.equal(e.revised,e.noise)
  assert.ok(probes.every(p=>!targets.some(t=>p.question.includes(t.person))))
})

test('019 duplicate color cannot identify an umbrella even when the model chooses one',()=>{
  const previous=origins.slice(0,2).map(e=>({...e,detail:'红色',prior:0}))
  const {line,topic,person,place,date,action}=targets[0]
  const event={line,topic,person,place,date,action,detail:'红色',prior:111,clue:'红色'}
  const update=apply(previous,messages[0][1],JSON.stringify({events:[event],updates:[]}))
  assert.deepEqual(update.rejected,['link-121'])
  assert.equal(update.state.at(-1).prior,0)
  assert.equal(update.state.at(-1).person,'小雨')
})

test('019 withdrawal clears stale colors on both later events, leaving both originals intact',()=>{
  const previous=expected('initial').filter(e=>e.line>=311 && e.line<400)
    .map(e=>({...e,detail:({311:'白色',321:'白色',314:'绿色',322:'绿色'})[e.line]??''}))
  const updates=[321,322].map(target=>({line:target+10,target,prior:0,clue:''}))
  const {state,rejected}=apply(previous,messages[2][2],JSON.stringify({events:[],updates}))
  assert.deepEqual(rejected,[])
  const active=activeEvents(state)
  assert.deepEqual(active.slice(-2).map(e=>[e.prior,e.detail]),[[0,''],[0,'']])
  assert.deepEqual(active.filter(e=>e.detail).map(e=>e.line),[311,314])
})

for (const phase of tested) test('019 controlled search resolves the exact event or abstains: '+phase,()=>{
  const reader=createReader(expected(phase))
  try {
    for (const {id,question} of probes) {
      const source=origins.find(o=>id==='q'+o.line)
      const target=targets.find(t=>t[phase]===source.line)
      const {records}=reader.handle({message:question},{subject:source.topic,terms:[source.topic],place:'',
        action:source.action==='购买'?'修好':'找回',field:'人物',time:[],modifiers:[source.place]})
      if (!target) {
        assert.deepEqual(records,[],question)
        continue
      }
      assert.deepEqual(records.map(r=>r.id),['e'+target.line],question)
      assert.ok([target.person,target.place,target.date].every(word=>records[0].text.includes(word)))
      assert.deepEqual(records[0].context.prior,{action:source.action,place:source.place,date:source.date,source:'主人亲述'})
    }
  } finally {reader.close()}
})
