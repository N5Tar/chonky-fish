import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { model } from '../episodic-014/run.mjs'
import { archive } from '../episodic-018/run.mjs'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { jobs } from './scenes.mjs'

const instructions='严格根据记忆修订任务输出一个合法 JSON 对象。不要对话或输出 Markdown。'
const prompt=[
  '你负责桌宠的记忆修订。current 是当前有效的事件记录，平常可信。找回或维修记录的 prior 是同一物品的丢失或购买事件行号，0 代表关系未知。basis 是建立当前关系时采用的消息行号。',
  'owner 是主人现在的请求。source 是可能提供的上次变更依据原话，属于历史资料。判断 owner 针对哪次找回或维修，只处理它与之前物品的关系，保留事件本身。',
  '主人只是要求核对时，查看 source 是否确实支持当前关联。若原话足以确认就 keep，原话被误读、并未授权该次变更则 revert（撤销上次变更，由程序恢复上一版）。没有原话可查且主人未给出新事实时 unresolved，不能猜测。',
  '主人现在明确撤回、否定且没给新答案，或明确表示自己不确定是哪件，选 clear（解除关系）。主人明确给出新的确定答案用 replace，若与当前相同也可 keep。要求核查本身不代表撤回。主人新陈述优先。',
  '只输出 {"operation":"keep|unresolved|revert|clear|replace","target":数字,"prior":数字,"clue":"字符串"}。operation 只选一个。target 是相应找回或维修记录的 line。只有 replace 需要填入新的丢失或购买事件行号 prior，clue 摘录 owner 中对应的地点或物品特征原词。其余操作 prior 为 0，clue 为空字符串。',
].join('\n')
const cache=archive(new URL('../../../../.ai/episodic-020/',import.meta.url))
export function requestFor({id,input}) {
  const job={id,baseInstructions:prompt,message:JSON.stringify(input),dynamicTools:[]}
  job.digest=createHash('sha256').update(JSON.stringify([model,instructions,job])).digest('hex')
  return job
}
export async function run(live=false) {
  const results=[]
  const pending=[]
  function validate(job) {
    const row=cache.read(job.id)
    assert.equal(row.digest,job.digest)
    assert.equal(row.id,job.id)
    assert.equal(row.model,model)
    assert.deepEqual(row.calls,[])
    assert.ok(row.reply.trim() && row.ms>0)
    results.push(row)
  }
  for (const job of jobs.map(requestFor)) {
    if (cache.present(job.id)) validate(job)
    else pending.push(job)
  }
  if (live && pending.length) {
    mkdirSync(cache.root,{recursive:true})
    await withIsolatedModel({model,developerInstructions:instructions},async request=>{
      for (const job of pending) {
        const row=await request(job)
        cache.save(job.id,row)
        validate(job)
        console.log(job.id,row.ms)
      }
    })
  }
  return results
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run(process.argv.includes('--live'))
  console.log('validated',rows.length,'of',jobs.length,'independent decisions')
}
