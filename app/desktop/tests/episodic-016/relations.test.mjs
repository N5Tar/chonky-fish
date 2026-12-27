import { test } from 'node:test'
import assert from 'node:assert/strict'
import { data, jobs } from './run.mjs'
import { scenes } from './scenes.mjs'
import { createRelations } from './algorithms/relations.mjs'

test('016 identical model inputs, labels and linkage withheld',()=>{
  assert.equal(new Set(data.catalog.map(n=>n.id)).size,109)
  assert.equal(new Set(jobs.map(j=>j.id)).size,24)
  for (const {id,turns} of scenes) {
    const [a,b] = jobs.filter(j=>j.id.startsWith(id+'-'))
    assert.deepEqual(a.message,turns.map(t=>t.message))
    assert.deepEqual(a.message,b.message)
    assert.deepEqual(a.dynamicTools,b.dynamicTools)
    assert.equal(a.baseInstructions,b.baseInstructions)
    assert.equal(a.dynamicTools[0].inputSchema.required.length,7)
    for (const t of turns) if (typeof t.target==='string') {
      assert.ok(data.catalog.find(n=>n.id===t.target).text.includes(t.goal.split('，')[0]))
    }
  }
})
function setup(t,options={}) {
  const engine = createRelations({...data,...options})
  t.after(engine.close)
  return (id,i,subject,action,place='',time=[],arm='linked')=>{
    const job=jobs.find(j=>j.id===id+'-'+arm)
    const args={subject,terms:[subject],action,place,time,modifiers:[],field:'人物'}
    const {records,trace}=engine.handle(job,args,i)
    assert.ok(!records.some(r=>'entity' in r || 'eligible' in r || 'action' in r))
    return trace.found
  }
}
test('016 require the specified action and record-specific part evidence',t=>{
  const ask=setup(t)
  assert.equal(ask('guitar',0,'吉他弦','调','柳街'),'s30')
  assert.equal(ask('guitar',0,'吉他弦','调','柳街',[],'flat'),null)
  assert.equal(ask('strings',0,'小提琴弦','调','西桥'),'r1')
  assert.equal(ask('lens',0,'相机镜头','洗','雨巷'),'r2')
  assert.equal(ask('lens',1,'相机','修','雨巷'),null)
  assert.equal(ask('brake',0,'山地车刹车','修','石园'),'r3')
  assert.equal(ask('brake',1,'山地车','修','北坡'),null)
})
test('016 date belongs to the named event and places are directional',t=>{
  const ask=setup(t)
  assert.equal(ask('kite',1,'风筝','找回','',['上个月']),'f0')
  assert.equal(ask('kite',1,'风筝','找回','',['上个月'],'flat'),'f1')
  assert.equal(ask('wallet',0,'钱包','找回','',['前天']),'u1b')
  assert.equal(ask('wallet',1,'钱包','找回','',['昨天']),'u2b')
  assert.equal(ask('radio',0,'收音机','修','花街'),'b1b')
  assert.equal(ask('radio',1,'收音机','修','花街'),'b2b')
  assert.equal(ask('fan',0,'电扇','修','',['上个月']),'b3b')
  assert.equal(ask('fan',1,'电扇','修','',['上个月']),'b4b')
})
test('016 no link, unconfirmed, cross-item, missing endpoints or reversed dates must fail closed',t=>{
  const ask=setup(t)
  assert.equal(ask('lamp',0,'台灯','修','南门'),null)
  assert.equal(ask('bottle',0,'水壶','找回','码头'),null)
  assert.equal(ask('lamp',1,'台灯','修'),'b6b')
  for (const options of [{links:[]},{links:[{from:'b1a',to:'b2b',confirmed:true}]},
    {catalog:data.catalog.filter(n=>n.id!=='b1a')},{catalog:data.catalog.filter(n=>n.id!=='b1b')},
    {catalog:data.catalog.map(n=>n.id==='b1a'?{...n,date:'2026-04-09'}:n)}]) {
    assert.equal(setup(t,options)('radio',0,'收音机','修'),null)
  }
})
test('016 distinguish two valid links without revealing names, enforce explicit destination',t=>{
  const ask=setup(t)
  assert.deepEqual(ask('folder',0,'画夹','找回'),scenes.find(s=>s.id==='folder').turns[0].target)
  assert.equal(ask('folder',1,'画夹','找回','茶馆'),'u6b')
  assert.deepEqual(ask('clock',0,'挂钟','修'),scenes.find(s=>s.id==='clock').turns[0].target)
  assert.equal(ask('clock',1,'挂钟','修','东门'),null)
})
