import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalog, scenes, today } from './scenes.mjs'
import { jobs } from './run.mjs'
import { createExperiment } from './algorithms/event.mjs'
import { createContext } from '../episodic-014/algorithms/context.mjs'

test('015 balanced live arms, no labels in requests or duplicate ids',()=>{
  assert.equal(new Set(catalog.map(n=>n.id)).size,74)
  assert.equal(new Set(jobs.map(j=>j.id)).size,36)
  assert.equal(jobs.reduce((n,j)=>n+j.message.length,0),72)
  for (const {id,turns} of scenes) {
    for (const t of turns) if (t.target) assert.ok(catalog.find(n=>n.id===t.target).text.includes(t.goal))
    const trio = jobs.filter(j=>j.id.startsWith(id+'-'))
    assert.equal(trio.length,3)
    for (const j of trio) {
      assert.deepEqual(j.message,turns.map(t=>t.message))
      assert.ok(!('target' in j || 'goal' in j))
      const keys = j.dynamicTools[0].inputSchema.required
      assert.equal(keys.length,j.arm==='time'?6:7)
      assert.equal(keys.includes('action'),j.arm==='event')
      assert.equal(keys.includes('time'),j.arm!=='base')
    }
  }
})

function setup(t) {
  const engine = createExperiment(catalog,today)
  t.after(engine.close)
  return (id,i,subject,place,time,action,options={})=>{
    const job = jobs.find(j=>j.id===id+(action===undefined?'-time':'-event'))
    const args = {subject,place,time,action,terms:[subject],modifiers:[],field:'人物',...options}
    return engine.handle(job,args,i).trace
  }
}
test('015 combined time, relative dates, event tags, and missing dates',t=>{
  const ask = setup(t)
  assert.equal(ask('both',0,'书法课','竹园',['冬天','星期六']).found,'d1')
  assert.equal(ask('both',1,'书法课','竹园',['夏天','星期六']).found,'d3')
  assert.equal(ask('kite',0,'风筝','河堤',['昨天']).found,'f0')
  assert.equal(ask('kite',1,'风筝','河堤',['上个月']).found,'f1')
  assert.equal(ask('festival',0,'花灯','古街',['春节期间']).found,'h0')
  assert.equal(ask('festival',1,'花灯','古街',['国庆']).found,'h1')
  assert.equal(ask('blank',0,'风筝','河堤',['前天']).found,null)
  assert.equal(ask('blank',0,'风筝','河堤',['昨天']).reason,'time-span')
  assert.equal(ask('blank',1,'风筝','河堤',['前天','昨天']).reason,'time-value')
})
test('015 same place and item, separate verbs and dates, reject guessed and unsupported actions',t=>{
  const ask = setup(t)
  assert.equal(ask('piano',0,'钢琴','琴房',[],'调').found,'x0')
  assert.equal(ask('piano',1,'钢琴','琴房',[],'修好').found,'x1')
  assert.equal(ask('piano',0,'钢琴','琴房',[],'修').reason,'action-span')
  assert.equal(ask('coat',1,'大衣','老街',[],'送').reason,'action-value')
  assert.equal(ask('guitar',0,'吉他','柳街',[],'调').found,'s30')
  assert.equal(ask('guitar',1,'吉他盒的锁','柳街',[],'修').found,null)
  assert.equal(ask('camera',1,'相机包','北门',[],'修').found,null)
  assert.equal(ask('violin',0,'小提琴','星湖',['昨天'],'修').found,'v0')
  assert.equal(ask('violin',1,'小提琴','星湖',['上个月'],'调音').found,'m1')
  assert.equal(ask('violin',1,'小提琴','星湖',['上个月']).found,null)
})
test('015 baseline delegates unchanged to the 014 host',t=>{
  const engine = createExperiment(catalog,today)
  const original = createContext(catalog)
  t.after(engine.close)
  t.after(original.close)
  const job = jobs.find(j=>j.id==='week-base')
  const params = {subject:'陶艺课',terms:['陶艺课'],season:'',weekday:'礼拜二',place:'青禾馆',field:'人物',modifiers:[]}
  assert.deepEqual(engine.handle(job,params,0),original.handle(job,params,0))
})
