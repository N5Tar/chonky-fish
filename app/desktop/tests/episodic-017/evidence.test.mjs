import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalog,links } from '../episodic-016/scenes.mjs'
import { cases } from './fixtures.mjs'
import { conditions, jobs, handle } from './run.mjs'
import { evidence } from './algorithms/evidence.mjs'

test('017 only evidence varies across paired questions; identical controls shared',()=>{
  assert.equal(new Set(cases.map(c=>c.id)).size,22)
  assert.equal(new Set(jobs.map(j=>j.id)).size,58)
  for (const q of cases) {
    const {target,prior,identity} = conditions.get(q.id)
    assert.equal(target.baseInstructions,identity.baseInstructions)
    assert.deepEqual(target.dynamicTools,prior.dynamicTools)
    assert.deepEqual(prior.dynamicTools,identity.dynamicTools)
    assert.equal(target.message,identity.message)
    assert.equal(target.dynamicTools[0].inputSchema.required.length,7)
    assert.ok(!('goal' in identity || 'group' in identity || 'candidate' in identity))
    if (['unconfirmed','choices'].includes(q.group)) {
      assert.equal(target,prior)
      assert.equal(prior,identity)
      continue
    }
    assert.equal(target.records.length,1)
    const [{context,...body}]=identity.records
    assert.deepEqual([body],target.records)
    assert.deepEqual(context,{...prior.records[0].context,sameEntity:true})
    assert.deepEqual(Object.keys(context.prior).sort(),['action','date','place','source'])
    assert.ok(!JSON.stringify(context).includes('item-'))
    if (q.group!=='mismatch') assert.ok(body.text.includes(q.goal))
    assert.ok(q.history.every(Boolean))
  }
})

test('017 same target and minimal evidence with correctly bound previous date and place',()=>{
  const kite=conditions.get('kite2').identity
  const bottle=conditions.get('bottle2').identity
  assert.equal(kite.records[0].context.prior.date,'2026-03-30')
  assert.ok(kite.records[0].text.includes('2026-04-08'))
  assert.equal(bottle.records[0].context.prior.place,'林场')
  assert.ok(bottle.records[0].text.includes('码头'))
  assert.deepEqual(handle(kite,{action:'找回'}).records,handle(kite,{action:'丢'}).records)
  assert.deepEqual(conditions.get('two1').target.records,[{by:'地点',values:['书店','茶馆'].sort()}])
  assert.deepEqual(conditions.get('unsigned1').target.records,[])
  assert.deepEqual(conditions.get('unsigned2').identity.records,[])
})

test('017 suppress both endpoints when hidden, withdrawn, ambiguous or cross-item',()=>{
  for (const id of ['k0','f0']) {
    for (const flags of [{visible:false},{withdrawn:true},{entity:'other'},{date:null}]) {
      const data={catalog:catalog.map(n=>n.id===id?{...n,...flags}:n),links}
      for (const arm of ['target','prior','identity']) assert.deepEqual(evidence(data,'f0',arm),[])
    }
  }
  const extra={from:'k1',to:'f0',confirmed:true}
  assert.deepEqual(evidence({catalog,links:[...links,extra]},'f0','identity'),[])
  assert.deepEqual(evidence({catalog,links:[]},'f0','identity'),[])
  assert.deepEqual(evidence({catalog,links},['u5b','u3b'],'identity'),[])
})
