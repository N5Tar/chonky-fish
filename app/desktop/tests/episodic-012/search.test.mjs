import {test} from 'node:test'
import assert from 'node:assert/strict'
import { arms, build } from './algorithms/search.mjs'
import { notes as catalog, all, questions } from './fixtures.mjs'

test('012 balanced questions, strict location filtering, no ungrounded direct match',()=>{
  assert.equal(catalog.length,24)
  assert.equal(new Set(all.map(q=>q.message)).size,54)
  assert.equal(new Set(catalog.map(r=>r.id)).size,24)
  const e=build(catalog)
  try{
    for(const q of questions.filter(q=>q.group==='direct')){
      for(const arm of arms)assert.equal(e.search(q.message,['台灯'],[['行李箱',0.99]],arm).records[0]?.id,q.target)
    }
    const q='我在东港丢的物品是谁找回来的？'
    const terms=['移动电源']
    const scores=[['充电宝',0.61]]
    assert.equal(e.search(q,terms,scores,'A').kind,'empty')
    for(const arm of ['B','C','D'])assert.equal(e.search(q,terms,scores,arm).records[0]?.id,'n01-0')
    assert.equal(e.search(q,terms,[['充电宝',0.59]],'C').kind,'empty')
    assert.equal(e.search('我在南园丢的充电宝是谁找回来的？',terms,scores,'D').kind,'empty')
    // The 011 resolver recognizes only places present in this test's vocabulary.
    assert.equal(e.search('我在北港丢的充电宝是谁找回来的？',terms,scores,'D').kind,'choices')
    assert.equal(e.search('我的充电宝谁找回来的？',terms,scores,'D').kind,'choices')
  } finally { e.close() }
})
