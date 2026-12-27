import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load, save, plan, rebuild } from './store.mjs'

test('semantic metadata survives rebuild, rename and targeted deletion', () => {
  const root = mkdtempSync(join(tmpdir(),'fish-010-'))
  const add = {op:'add',title:'橘猫取名',terms:['橘猫','名字'],text:'橘猫叫星星。',lines:[1]}
  const one = plan([], [add], ['橘猫叫星星。'], ()=>'aaaa11112222')
  save(root,[],one)
  const changed = plan(load(root), [{...add, op:'replace',id:one[0].id,title:'橘猫新名',text:'橘猫叫月亮。'}], ['橘猫改名月亮。'])
  save(root,one,changed)
  assert.equal(changed[0].revision,2)
  assert.equal(readdirSync(root).length,1)
  assert.ok(!readFileSync(join(root,readdirSync(root)[0]),'utf8').includes('星星'))
  const idx = rebuild(load(root))
  assert.equal(idx.search('我家橘猫的名字','名字')[0].text,'橘猫叫月亮。')
  idx.close()
  const remove = {op:'remove',id:changed[0].id,lines:[1]}
  assert.throws(()=>plan(changed,[remove],['提一下橘猫']))
  assert.throws(()=>plan(changed,[{...remove,id:'../outside'}],['忘掉橘猫']))
  assert.throws(()=>save(root,one,[]))
  save(root,changed,plan(changed,[remove],['忘掉橘猫']))
  const empty = rebuild(load(root))
  assert.deepEqual(empty.search('橘猫','月亮'),[])
  empty.close()
  assert.deepEqual(readdirSync(root),[])
  rmdirSync(root)
})
