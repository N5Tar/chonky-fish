import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { model, developerInstructions, baseInstructions } from '../episodic-014/run.mjs'
import { defineTool } from '../episodic-015/run.mjs'
import { catalog, links, today } from '../episodic-016/scenes.mjs'
import { cases } from './fixtures.mjs'
import { evidence } from './algorithms/evidence.mjs'

const root = new URL('../../../../.ai/episodic-017/',import.meta.url)
const file = id=>new URL(id+'.json',root)
export const present = id=>existsSync(file(id))
export const read = id=>JSON.parse(readFileSync(file(id),'utf8').replace(/^\uFEFF/,''))
export const save = (id,row)=>writeFileSync(file(id),JSON.stringify(row,null,2),{flag:'wx'})
const hash = x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const version = hash([model,developerInstructions,...['algorithms/evidence.mjs','../episodic-codex.mjs']
  .map(p=>readFileSync(new URL(p,import.meta.url),'utf8'))])
export const arms = ['target','prior','identity']
const orders = [[0,1,2],[1,2,0],[2,0,1],[2,1,0],[0,2,1],[1,0,2]]
export const jobs = [], conditions = new Map()
for (const [i,{id,message,history,candidate}] of cases.entries()) {
  const group = {}
  const unique = new Map()
  for (const index of orders[i%6]) {
    const arm = arms[index]
    const records = evidence({catalog,links},candidate,arm)
    const key = hash(records)
    if (!unique.has(key)) {
      const job = {id:id+'-'+arm,message,records,dynamicTools:[defineTool('event')],
        baseInstructions:baseInstructions+'本段对话中的今天是 '+today+'。'+(history.length?
          '\n前一轮可见对话为 '+JSON.stringify({主人:history[0],大肥鱼:history[1]}):'')}
      job.digest=hash([version,job])
      jobs.push(job)
      unique.set(key,job)
    }
    group[arm]=unique.get(key)
  }
  conditions.set(id,group)
}

// Every retry sees the same frozen candidate, regardless of rewritten search words.
// Only records cross the tool boundary. Tags and expected answers stay offline.
export function handle(job,args) {
  return {records:job.records,trace:{args,evidenceHash:hash(job.records)}}
}
export function verify(job,row) {
  assert.equal(row.id,job.id)
  assert.equal(row.digest,job.digest)
  assert.equal(row.model,model)
  assert.ok(row.reply.trim() && row.ms>0)
  for (const call of row.calls) assert.deepEqual(call,handle(job,call.args).trace)
}
async function main() {
  const pending = jobs.filter(job=>!present(job.id))
  for (const job of jobs) if (present(job.id)) verify(job,read(job.id))
  console.log('questions',cases.length,'distinct inputs',jobs.length,'saved',jobs.length-pending.length,'remaining',pending.length)
  if (!process.argv.includes('--live') || !pending.length) return
  mkdirSync(root,{recursive:true})
  await withIsolatedModel({model,developerInstructions,handle},async request=>{
    for (const job of pending) {
      const row = await request(job)
      verify(job,row)
      save(job.id,row)
      console.log('saved',row.calls.length,row.ms)
    }
  })
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await main()
