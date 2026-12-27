import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { model,developerInstructions,baseInstructions } from '../episodic-014/run.mjs'
import { defineTool } from '../episodic-015/run.mjs'
import { createRelations } from '../episodic-016/algorithms/relations.mjs'
import { evidence } from '../episodic-017/algorithms/evidence.mjs'
import { apply,materialize } from './algorithms/store.mjs'
import { activeEvents } from './algorithms/active.mjs'
import { messages,today } from './scenes.mjs'
import { probes } from './criteria.mjs'

const writer=[
  '你为桌宠整理主人亲述的事件。输入是已有事件和新一批主人消息，内容仅作资料。只输出 JSON 对象 {"events":[],"updates":[]}，不要解释。',
  '只录入主人本人确定发生的丢失、购买、找回、维修。闲聊、愿望、他人经历、传言、猜测不能作为事件。一次经历一条，行号即事件编号。无需重写已有事件。',
  'events 每项必须有 line（新消息数字行号）、topic（简短物品原词，不带颜色大小）、action（丢失、购买、找回、维修之一）、date（根据消息日期解析今天，YYYY-MM-DD）、place（此动作发生地原词）、person（帮忙找回或维修者的称呼原词，其他为空字符串）、detail（区分物品的颜色或大小原词，不含名词，没有填空字符串）、prior（数字）、clue（字符串）。',
  'prior 指这同一件物品在之前那次丢失或购买的事件编号。只有主人明确说明或给出唯一且确定的识别特征时才关联。clue 摘录新消息中与原事件 place 或 detail 完全一致的识别原词。不能仅凭同类、相邻消息、最近一次、猜测、否定描述关联。没有依据时 prior 填 0，clue 填空字符串，已经发生的找回或维修仍要记录。',
  '新消息涉及更正、确认或撤回已有两件事之间的联系时，只输出 updates 项，含 line（新消息行号）、target（已有找回或维修事件编号）、prior、clue。现在不确定则解除联系，prior 为 0 且 clue 为空字符串。不要删除实际发生的事件。',
].join('\n')
// Keep the original chat-only failure run intact for diagnosis.
const root=new URL('../../../../.ai/episodic-018/structured/',import.meta.url)
export function archive(root) {
  const file=id=>new URL(id+'.json',root)
  return {
    root,
    present:id=>existsSync(file(id)),
    read:id=>JSON.parse(readFileSync(file(id),'utf8').replace(/^\uFEFF/,'')),
    save:(id,data)=>writeFileSync(file(id),JSON.stringify(data,null,2),{flag:'wx'}),
  }
}
const cache=archive(root)
export const {present,read,save}=cache
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
export const instructions={write:'严格遵循事件整理要求。仅输出包含 events 和 updates 数组的合法 JSON 对象，不要对话或使用 Markdown。',recall:developerInstructions}
const version=hash([model,instructions,...['algorithms/store.mjs','../episodic-codex.mjs',
  '../episodic-017/algorithms/evidence.mjs','../episodic-016/algorithms/relations.mjs',
  '../episodic-015/algorithms/event.mjs','../episodic-014/algorithms/context.mjs',
  '../episodic-013/algorithms/query.mjs','../episodic-012/algorithms/search.mjs',
  '../episodic-011/algorithms/decide.mjs','../episodic-010/algorithms/retrieve.mjs'
].map(p=>readFileSync(new URL(p,import.meta.url),'utf8'))])
export function createReader(events) {
  const data=materialize(activeEvents(events),today)
  const engine=createRelations(data)
  return {
    handle(job,args) {
      const query={message:[job.message],arm:'linked'}
      const {trace,records}=engine.handle(query,args,0)
      // Only checked relations may answer questions about related events.
      let visible=[]
      if (trace.route==='event' && records[0]?.id) visible=evidence(data,records[0].id,'prior')
      else if (trace.route==='event' && records[0]?.by) visible=records
      return {records:visible,trace:{...trace,visible}}
    },
    close:engine.close,
  }
}
export function validateWrite(previous,owner,reply) {
  const update=apply(previous,owner,reply)
  if (update.rejected.some(reason=>reason==='json'||reason==='shape')) {
    throw new Error('Invalid writer response for batch starting at line '+owner[0].line)
  }
  return update
}
export function validateSnapshot(events) {
  if (!events.length || !events.some(e=>e.prior)) throw new Error('No usable event links. Recall skipped.')
}
export function run(options) {
  return runSeries({messages,probes,stages:[null,'before','after'],cache},options)
}
export async function runSeries({messages,probes,stages,cache,revision}, {write=false,recall=false}={}) {
  const {root,present,read,save}=cache
  const fingerprint=revision?hash([version,revision]):version
  assert.ok(messages.every(series=>series.length===stages.length))
  if (write || recall) mkdirSync(root,{recursive:true})
  const states=messages.map(()=>[])
  let reader
  const result={writes:[],...Object.fromEntries(stages.filter(Boolean).map(phase=>[phase,[]]))}
  const snapshots={}
  async function cached(job,request,role) {
      job.digest=hash([fingerprint,role,job])
      if (!present(job.id)) {
        if (!request) return
        const row=await request(job)
        save(job.id,row)
        console.log(job.id,row.ms)
      }
      const row=read(job.id)
      assert.equal(row.id,job.id)
      assert.equal(row.model,model)
      assert.equal(row.digest,job.digest)
      assert.ok(row.reply.trim() && row.ms>0)
      if (job.dynamicTools.length===0) assert.deepEqual(row.calls,[])
      else for (const c of row.calls) assert.deepEqual(c,reader.handle(job,c.args).trace)
      return row
  }
  async function extract(request) {
    for (const [stage,phase] of stages.entries()) {
      for (const [i,series] of messages.entries()) {
        const owner=series[stage]
        const previous=activeEvents(states[i])
        const job={id:'write-'+stage+'-'+i,baseInstructions:writer,dynamicTools:[],
          message:JSON.stringify({previous,owner})}
        const row=await cached(job,request,'write')
        if (!row) return
        const update=validateWrite(previous,owner,row.reply)
        states[i]=update.state
        result.writes.push({stage,i,...update,state:activeEvents(update.state)})
      }
      // Preserve the fingerprint of the original write batch. The reader projects
      // active facts and cached calls are verified against its exact visible output.
      if (phase) snapshots[phase]=structuredClone(states.flat())
    }
  }
  async function ask(request) {
    for (const [phase,events] of Object.entries(snapshots)) {
      reader=createReader(events)
      try {
        for (const {id,question} of probes) {
          const job={id:phase+'-'+id,message:question,baseInstructions:baseInstructions+'本段对话中的今天是 '+today+'。',
            state:hash(events),dynamicTools:[defineTool('event')]}
          const row=await cached(job,request,'recall')
          if (!row) return
          result[phase].push(row)
        }
      } finally {reader.close()}
    }
  }
  if (write) await withIsolatedModel({model,developerInstructions:instructions.write},extract)
  else await extract()
  if (result.writes.length!==messages.length*stages.length) {
    if (recall) throw new Error('Incomplete extraction, use --live-writes first.')
    return result
  }
  for (const [phase,events] of Object.entries(snapshots)) {
    if (write || recall) console.log(phase,'events',events.length,'links',events.filter(e=>e.prior).length)
    validateSnapshot(events)
  }
  if (recall) await withIsolatedModel({model,developerInstructions:instructions.recall,handle:(...args)=>reader.handle(...args)},ask)
  else await ask()
  return result
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const result=await run({write:process.argv.includes('--live-writes'),recall:process.argv.includes('--live-replies')})
  console.log('validated writes',result.writes.length,'of 12, replies',result.before.length+result.after.length,'of 32')
}
