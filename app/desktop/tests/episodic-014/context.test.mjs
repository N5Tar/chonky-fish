import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createContext } from './algorithms/context.mjs'
import { catalog, scenes } from './scenes.mjs'
import { jobs } from './run.mjs'

test('014 paired isolated sessions differ only in exposed fields',()=>{
  assert.equal(new Set(catalog.map(n=>n.id)).size,56)
  assert.equal(new Set(jobs.map(j=>j.id)).size,24)
  assert.equal(jobs.reduce((n,j)=>n+j.message.length,0),72)
  for (const {id,turns} of scenes) {
    const [a,b] = jobs.filter(j=>j.id.startsWith(id+'-'))
    assert.deepEqual(a.message,b.message)
    assert.deepEqual(a.message,turns.map(t=>t.message))
    assert.equal(a.dynamicTools[0].description,b.dynamicTools[0].description)
    for (const job of [a,b]) {
      const keys = job.dynamicTools[0].inputSchema.required
      assert.equal(keys.length,job.arm==='full'?7:3)
      assert.ok(keys.includes('subject') && keys.includes('terms') && keys.includes('modifiers'))
    }
    for (const {target} of turns) if (typeof target==='string') assert.ok(catalog.some(n=>n.id===target))
  }
})

test('014 preserve the other dimension across two updates and normalize weekdays',t=>{
  const engine = createContext(catalog)
  t.after(engine.close)
  for (const job of jobs.filter(j=>j.id.startsWith('court-'))) {
    const params = {subject:'羽球课',terms:['羽毛球课'],modifiers:[]}
    const conditions = [['北馆','星期五'],['南馆','星期五'],['南馆','周一']]
    conditions.forEach(([place,weekday],i)=>{
      const args = job.arm==='compact'?params:{...params,place,weekday,season:'',field:'人物'}
      assert.equal(engine.handle(job,args,i).trace.found,['g21','g23','g22'][i])
    })
  }
})

test('014 only owner spans, no future or tool-only clues, bounded history',t=>{
  const engine = createContext(catalog)
  t.after(engine.close)
  const job = jobs.find(j=>j.id==='clay-full')
  const params = {subject:'陶艺课',terms:['陶艺课'],modifiers:[],place:'青禾馆',weekday:'',season:'',field:'人物'}
  assert.deepEqual(engine.handle(job,params,0).records,[{by:'星期',values:['周二','周六'].sort()}])
  assert.equal(engine.handle(job,{...params,weekday:'周六'},0).trace.reason,'span')
  assert.equal(engine.handle(job,{...params,subject:'黎老师'},1).trace.reason,'span')
  assert.equal(engine.handle({...job,message:[...job.message,'再说一次']},params,3).trace.reason,'span')
  assert.equal(engine.handle(job,{...params,weekday:'礼拜二'},1).trace.found,'g00')
  assert.equal(engine.handle(job,{...params,weekday:'周六'},2).trace.found,'g01')
})

test('014 explicit retraction, place reference across topic change, and unknown venue',t=>{
  const engine = createContext(catalog)
  t.after(engine.close)
  const ask = (id,i,subject,modifiers=[])=>engine.handle(jobs.find(j=>j.id===id+'-compact'),
    {subject,terms:[subject],modifiers},i).trace.found
  assert.equal(ask('photos',1,'洗照片',['新街']),'g32')
  assert.equal(ask('side',2,'相机'),'s20')
  assert.equal(ask('shift',1,'吉他'),'s30')
  const args = {subject:'陶艺课',terms:['陶艺课'],modifiers:[],place:'河畔馆',weekday:'周二',season:'',field:'人物'}
  assert.equal(engine.handle(jobs.find(j=>j.id==='unknown-full'),args,0).trace.found,null)
})
