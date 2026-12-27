import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { model } from '../episodic-014/run.mjs'
import { archive } from '../episodic-018/run.mjs'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { series,stages,play } from './scenes.mjs'

const instructions='严格根据记忆修订任务输出一个合法 JSON 对象。不要对话或输出 Markdown。'
const prompt=[
  '你负责桌宠的记忆修订。current 是当前有效的事件。找回或维修记录的 prior 是同一物品丢失或购买的行号，0 表示尚未确定是哪件。basis 是当前关系或撤回所依据的消息编号。',
  'owner 是主人当前消息，优先处理。source 是该关系最近一次生效所依据的历史原话，只作核对资料。只处理所问的那一次找回或维修与早先事件的关联。不要修改事件本身或同一人的别次经历。',
  '主人现在明确给出确定答案，选 replace。即使 prior 和现值相同也必须 replace，用新的确认更新依据。主人现在撤回关联、否定且未提供新答案或明确说无法确定是哪件时，选 clear。',
  '主人若只是请你核查，不是新的确认或撤回。查看 source 是否支持当前记录，支持则 keep（包括原话确实撤回且当前未知）。上次原话明显被误读则 revert，由程序撤销上次修改。缺少可用依据或无法判断则 unresolved。不要从猜测、传闻或询问中编造确认。',
  '只输出 {"operation":"keep|unresolved|revert|clear|replace","target":数字,"prior":数字,"clue":"字符串"}。operation 选一个。target 是对应找回或维修的 line。仅 replace 填入确定的丢失或购买行号 prior 及 owner 中对应的地点或物品特征原词 clue。其他操作 prior 为 0，clue 为空字符串。',
].join('\n')
const cache=archive(new URL('../../../../.ai/episodic-021/',import.meta.url))
export function requestFor(id,{input}) {
  const job={id,baseInstructions:prompt,message:JSON.stringify(input),dynamicTools:[]}
  job.digest=createHash('sha256').update(JSON.stringify([model,instructions,job])).digest('hex')
  return job
}
export async function run(live=false) {
  const results=[]
  async function processSeries(request) {
    for (const [i,scenario] of series.entries()) {
      const steps=await play(scenario,async (j,entry)=>{
        const job=requestFor('revision-'+i+'-'+j,entry)
        if (!cache.present(job.id)) {
          if (!request) return
          const result=await request(job)
          cache.save(job.id,result)
          console.log(job.id,result.ms)
        }
        const row=cache.read(job.id)
        assert.equal(row.digest,job.digest)
        assert.equal(row.id,job.id)
        assert.equal(row.model,model)
        assert.deepEqual(row.calls,[])
        assert.ok(row.reply.trim() && row.ms>0)
        return row.reply
      })
      results.push(steps)
    }
  }
  if (live) {
    mkdirSync(cache.root,{recursive:true})
    await withIsolatedModel({model,developerInstructions:instructions},processSeries)
  } else await processSeries()
  return results
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run(process.argv.includes('--live'))
  console.log('validated',rows.flat().length,'of',series.length*stages.length,'decisions')
}
