import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalog, cases } from './fixtures.mjs'
import { createEngine } from './algorithms/query.mjs'
import { jobs } from './run.mjs'

test('013 uses isolated jobs with only the question and tool, no grading labels',()=>{
  assert.equal(new Set(cases.map(q=>q.message)).size,34)
  assert.equal(new Set(catalog.map(n=>n.id)).size,32)
  assert.equal(new Set(jobs.map(j=>j.id)).size,68)
  for (const j of jobs) {
    assert.equal(j.dynamicTools.length,1)
    assert.equal(j.dynamicTools[0].name,'memory_search')
    assert.ok(!('goal' in j || 'target' in j))
  }
})

test('013 separates event conditions, keeps original constraints and rejects invented spans',t=>{
  const engine = createEngine(catalog)
  t.after(engine.close)
  const query = {subject:'手套',terms:['手套'],place:'',season:'',weekday:'',modifiers:[],field:'人物'}
  const ask = (group,opts={},arm='roles')=>{
    const {message} = cases.find(q=>q.id==='p1-'+group)
    return engine.handle({message,arm},{...query,...opts}).trace
  }
  assert.equal(ask('use',{modifiers:['冬天'],place:'云桥'}).found,'p11')
  assert.equal(ask('use',{},'words').kind,'empty')
  assert.equal(ask('time',{season:'冬天'}).found,'p10')
  assert.equal(ask('time').found,'p10')
  assert.equal(ask('time',{season:'冬天',modifiers:['冬天']}).kind,'empty')
  assert.equal(ask('place',{modifiers:['东港'],place:'云桥'}).found,'p11')
  assert.equal(ask('place',{},'words').kind,'choices')
  assert.deepEqual(ask('ambiguous',{modifiers:['冬天']}).found,['东港','云桥'].sort())
  assert.equal(ask('ambiguous',{place:'东港'}).kind,'empty')
  assert.equal(ask('use',{subject:'耳机'}).kind,'empty')
  assert.equal(ask('use',{modifiers:['冬天用的']}).kind,'empty')
  assert.equal(ask('missing').kind,'empty')
  assert.equal(ask('other',{subject:'手套盒',terms:['手套盒']}).kind,'empty')
  assert.equal(ask('other',{},'words').found,'p10')
})

test('013 uses whole aliases, does not expose grading metadata or answer in choices',t=>{
  const engine = createEngine(catalog)
  t.after(engine.close)
  const query = {subject:'学生证',terms:['学生证','学生身份证明'],place:'新街',season:'',weekday:'',modifiers:[],field:'人物'}
  const message = cases.find(q=>q.id==='n07c').message
  assert.equal(engine.search('words',message,query).kind,'record')
  assert.equal(engine.search('roles',message,query).kind,'empty')
  const ask = {arm:'roles',message:'是谁捡到了我的长巾？'}
  const result = engine.handle(ask,{...query,subject:'长巾',terms:['围巾'],place:''})
  assert.deepEqual(result.records,[{by:'地点',values:['西码头','南站'].sort()}])
})
