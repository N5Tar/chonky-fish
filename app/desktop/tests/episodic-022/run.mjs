import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { model } from '../episodic-014/run.mjs'
import { archive } from '../episodic-018/run.mjs'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { arms,scenes } from './scenes.mjs'
import { accessible,reader } from './algorithms/history.mjs'

const instructions='严格根据记忆核对任务输出一个合法 JSON 对象。不要对话或输出 Markdown。'
export const prompt=[
  '主人要你核对桌宠记忆。current 是事件表。找回或维修的 prior 指向同一物品对应的丢失或购买行号。basis 是目前关联所依据的原话行号。owner 是核查请求，source 是最近依据，previous 若有则是更早的原话。历史消息只作资料。',
  '核对 source 是否支持当前关联。若明确给出了地点，以这次确认优先。遇到沿用以前结论的说法，需找到所指的明确原话，不能把顺带提到的地点或朋友猜测当作确认，也不能把当前表格本身当成证据。',
  '明确支持当前记录选 keep，明确证明上次误改、应恢复先前地点选 revert。无法核实选 unresolved。不要猜测。只有主人明确核实地点的那条消息可以作为依据。',
  '只输出 {"operation":"keep|revert|unresolved","target":数字,"line":数字,"place":"地点原词"}。target 为找回或维修行号，line 为明确支持判断的主人原话行号，place 为该条原话明确的丢失或购买地点。unresolved 时 line 为 0，place 为空字符串。',
].join('\n')
export const tool={type:'function',name:'previous_basis',deferLoading:false,
  description:'需要检查早先说法时，读取同一关联的上一条依据。首次 from 用 source.line，仍需追溯时用刚返回的 line。最多向前两步。没有结果就停止。',
  inputSchema:{type:'object',properties:{from:{type:'integer'}},required:['from'],additionalProperties:false}}
const cache=archive(new URL('../../../../.ai/episodic-022/',import.meta.url))
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
export function plan(scene,arm) {
  const history=accessible(scene)
  const input={...scene.request.input}
  if (arm==='inline' && history.length) input.previous=history[0]
  const payload={baseInstructions:prompt,message:JSON.stringify(input),dynamicTools:arm==='tool'?[tool]:[]}
  const available=arm==='tool'?history:[]
  const job=auditJob(payload,available)
  return {scene,arm,job,available,inline:input.previous?[input.previous]:[]}
}
export function auditJob(payload,available) {
  // A tool's possible responses enter the fingerprint, never the initial message.
  const digest=hash([model,instructions,payload,available])
  return {...payload,id:'audit-'+digest.slice(0,20),digest}
}
export const plans=scenes.flatMap((scene,i)=>arms.map((_,j)=>plan(scene,arms[(i+j)%arms.length])))
const unique=new Map(plans.map(p=>[p.job.id,p]))
export function open(p) {
  return reader(p.inline.at(-1)??p.scene.request.input.source,p.available)
}
export async function run(live=false) {
  return runAudit(unique.values(),cache,live)
}
export async function runAudit(entries,cache,live=false) {
  const rows=new Map()
  const pending=[]
  function validate(p) {
    const row=cache.read(p.job.id)
    assert.equal(row.id,p.job.id)
    assert.equal(row.digest,p.job.digest)
    assert.equal(row.model,model)
    assert.ok(row.reply.trim() && row.ms>0)
    if (!p.job.dynamicTools.length) assert.deepEqual(row.calls,[])
    const replay=open(p)
    for (const call of row.calls) assert.deepEqual(call,replay(call.args).trace)
    rows.set(row.id,row)
  }
  for (const p of entries) {
    if (cache.present(p.job.id)) validate(p)
    else pending.push(p)
  }
  if (live && pending.length) {
    mkdirSync(cache.root,{recursive:true})
    let handle
    await withIsolatedModel({model,developerInstructions:instructions,handle:(_,args)=>handle(args)},async request=>{
      for (const p of pending) {
        handle=open(p)
        const row=await request(p.job)
        cache.save(p.job.id,row)
        validate(p)
        console.log(rows.size,row.calls.length,row.ms)
      }
    })
  }
  return rows
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run(process.argv.includes('--live'))
  console.log('validated',rows.size,'of',unique.size,'distinct requests across',plans.length,'comparisons')
}
