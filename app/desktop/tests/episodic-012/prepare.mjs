import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { all } from './fixtures.mjs'
import { model, read, save, hash, present, expansion, terms, inputs } from './shared.mjs'

assert.equal(new Set(all.map(q=>q.message)).size,54)
assert.equal(inputs.concepts.length,18)
if (!present('vectors')) {
  const r=spawnSync('python',['-B','-X','utf8',fileURLToPath(new URL('encode.py',import.meta.url))],
    {input:JSON.stringify(inputs),encoding:'utf8',windowsHide:true})
  if (r.error) throw r.error
  assert.equal(r.status,0,r.stderr)
  save('vectors',{digest:hash(inputs),...JSON.parse(r.stdout)})
}
assert.equal(read('vectors').digest,hash(inputs))
const pending=all.filter(q=>!present(expansion(q).id))
for (const q of all) if(present(expansion(q).id)) terms(q)
console.log('concepts',inputs.concepts.length,'questions',all.length,'expansions pending',pending.length)
if (process.argv.includes('--live') && pending.length){
  await withIsolatedModel({model,developerInstructions:'使用指定的 JSON 格式。'},async request=>{
    for(const q of pending){
      const job=expansion(q)
      const row=await request(job)
      save(job.id,row)
      terms(q)
      console.log(job.id,row.ms)
    }
  })
}
