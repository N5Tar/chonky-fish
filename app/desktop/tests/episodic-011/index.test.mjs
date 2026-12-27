import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rebuild } from '../episodic-010/store.mjs'
import { materialize,createExperiment } from './index.mjs'
import { cases } from './scenes.mjs'
import { goals,slot } from './criteria.mjs'

test('011 common pool, missing evidence, clue isolation and progressive disclosure',()=>{
  const texts=['周二我去车站，阿禾帮我找回了手套。','周四我去车站，阿奇给我寄回了手套。']
  const tags=texts.map((text,i)=>({topic:'手套',line:i+1,aliases:['防寒手套'],
    facets:{星期:i?'周四':'周二',地点:'车站',场景:'凭空生成的线索'},fields:['人物','名字']}))
  const notes=materialize(texts,{reply:JSON.stringify({notes:tags})})
  const engine=createExperiment(notes)
  const baseline=rebuild(notes)
  const turns=['帮我找手套的是谁？','星期四。']
  const tri=(message,query,i=0)=>engine.handle({message,arm:'tri'},{query},i).records
  try {
    assert.deepEqual(tri(turns,'手套 周二'),[{by:'星期',values:['周二','周四']}])
    assert.equal(tri(turns,'星期四',1)[0].text,texts[1])
    assert.deepEqual(tri(['星期三谁找到了手套'],'周二 手套'),[])
    assert.deepEqual(tri(['周四那副手套什么颜色？'],'周四 手套'),[])
    for (const t of turns) {
      const top=engine.handle({message:[t],arm:'top'},{query:'手套'},0).records
      assert.deepEqual(top,baseline.search(t,'手套'))
    }
  } finally { baseline.close(); engine.close() }
})
test('011 each topic has five scored turns',()=>{
  for(const topic of Object.keys(goals)){
    assert.deepEqual(cases.filter(c=>c.id.startsWith(topic)).flatMap(c=>c.turns.map((_,i)=>slot(c.id,i))),[0,1,2,3,4])
  }
})
