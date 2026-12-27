import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { schema, model, developerInstructions, baseInstructions } from '../episodic-014/run.mjs'
import { catalog, scenes, today } from './scenes.mjs'
import { createExperiment } from './algorithms/event.mjs'

export function defineTool(arm) {
  const base = schema('full')
  if (arm==='base') return base
  const {season,weekday,...properties} = base.inputSchema.properties
  properties.time = {type:'array',items:{type:'string'},maxItems:4,description:
    '事件发生时间。从主人原话逐个摘录季节、星期、相对日期、月份或节日原词，多个条件分开写。不改写、不换算，已被替换的条件不要填。未说明填空数组。'}
  if (arm==='event') {
    properties.subject = {...properties.subject,description:
      '优先摘录物品本身的连续原词，保留区分配件的部分，动作单列。课程等活动保留完整活动名。'}
    properties.action = {type:'string',description:
      '所问事件的核心动作。仅摘录最短的动词原词，不要带物品、人物、地点或语气词。动词和物品交错时只取动词，未说明填空字符串。'}
  }
  return {...base,inputSchema:{...base.inputSchema,properties,required:Object.keys(properties)}}
}
const root = new URL('../../../../.ai/episodic-015/',import.meta.url)
const file = id=>new URL(id+'.json',root)
export const present = id=>existsSync(file(id))
export const read = id=>JSON.parse(readFileSync(file(id),'utf8').replace(/^\uFEFF/,''))
export const save = (id,row)=>writeFileSync(file(id),JSON.stringify(row,null,2),{flag:'wx'})
const hash = x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const version = hash([model,developerInstructions,catalog,today,...['algorithms/event.mjs',
  '../episodic-014/algorithms/context.mjs','../episodic-013/algorithms/query.mjs',
  '../episodic-012/algorithms/search.mjs','../episodic-011/algorithms/decide.mjs',
  '../episodic-010/algorithms/retrieve.mjs','../episodic-codex.mjs'].map(p=>readFileSync(new URL(p,import.meta.url),'utf8'))])
export const arms = ['base','time','event']
const permutations = [[0,1,2],[1,2,0],[2,0,1],[2,1,0],[0,2,1],[1,0,2]]
export const jobs = scenes.flatMap(({id,turns},i)=>permutations[i%6].map(j=>{
  const arm = arms[j]
  const job = {id:id+'-'+arm,arm,message:turns.map(t=>t.message),
    baseInstructions:baseInstructions+'本段对话中的今天是 '+today+'。',dynamicTools:[defineTool(arm)]}
  return {...job,digest:hash([version,job])}
}))
export function verify(engine,job,row) {
  assert.equal(row.id,job.id)
  assert.equal(row.model,model)
  assert.equal(row.digest,job.digest)
  assert.equal(row.turns.length,job.message.length)
  row.turns.forEach(({calls,reply,ms},i)=>{
    assert.ok(reply.trim() && ms>0)
    for (const c of calls) assert.deepEqual(c,engine.handle(job,c.args,i).trace)
  })
}

async function main() {
  const engine = createExperiment(catalog,today)
  try {
    const pending = jobs.filter(job=>!present(job.id))
    for (const job of jobs) if (present(job.id)) verify(engine,job,read(job.id))
    console.log('notes',catalog.length,'scenes',scenes.length,'saved',jobs.length-pending.length,'remaining',pending.length)
    if (!process.argv.includes('--live') || !pending.length) return
    mkdirSync(root,{recursive:true})
    await withIsolatedModel({model,developerInstructions,handle:engine.handle},async request=>{
      for (const job of pending) {
        const row = await request(job)
        verify(engine,job,row)
        save(job.id,row)
        console.log(row.id,row.turns.map(t=>t.calls.length).join(','))
      }
    })
  } finally { engine.close() }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await main()
