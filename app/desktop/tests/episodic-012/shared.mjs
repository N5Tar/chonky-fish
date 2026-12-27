import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { materialize } from '../episodic-011/index.mjs'
import { stories } from '../episodic-011/scenes.mjs'
import { all,notes } from './fixtures.mjs'

export const model='gpt-6.3-astra'
const root=new URL('../../../../.ai/',import.meta.url)
export const dir=new URL('episodic-012/',root)
export const catalog=[...notes,...materialize(stories,JSON.parse(readFileSync(new URL('episodic-011/tags.json',root),'utf8')))]
export const concepts=Array.from(new Set(catalog.map(n=>n.topic))).sort().map(topic=>({
  topic,terms:[...new Set(catalog.filter(n=>n.topic===topic).flatMap(n=>n.terms))],
}))
export const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
export const file=key=>new URL(key+'.json',dir)
export const read=key=>JSON.parse(readFileSync(file(key),'utf8'))
export const save=(key,data)=>{mkdirSync(dir,{recursive:true});writeFileSync(file(key),JSON.stringify(data,null,2),{flag:'wx'})}
export const present=key=>existsSync(file(key))
const instruction='你在为私人经历检索扩展主题词。只返回 JSON 对象 {"terms":[]}。根据主人的问句提取物品或活动，并补充至多四个可能的同义说法或惯用名，含原词共不超过五个短词。不要扩展到相关但不同的物品。不要输出地点、时间、人名、猜测的答案或解释。'
export function expansion(q) {
  const id='terms-'+q.id
  return {id,message:q.message,baseInstructions:instruction,dynamicTools:[],digest:hash([q.message,instruction,model])}
}
export function terms(q) {
  const job=expansion(q)
  const row=read(job.id)
  if(row.digest!==job.digest || row.model!==model)throw new Error('stale expansion '+q.id)
  const v=JSON.parse(row.reply.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'')).terms
  if(!Array.isArray(v)||!v.every(s=>typeof s==='string')) throw new Error('bad terms '+q.id)
  return v.map(s=>s.trim()).filter(s=>s.length&&s.length<=30).slice(0,5)
}
export const inputs={concepts,questions:all.map(({id,message})=>({id,message}))}
