import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { archive } from '../episodic-018/run.mjs'
import { scenes } from '../episodic-022/scenes.mjs'
import { accessible } from '../episodic-022/algorithms/history.mjs'
import { prompt,tool,auditJob,runAudit } from '../episodic-022/run.mjs'

export const arms=['inline2','hybrid','tool']
const cache=archive(new URL('../../../../.ai/episodic-023/',import.meta.url))
const followUp={...tool,description:'若内附的 previous 仍引用更早的说法，可再读同一关联的上一条依据。from 用 previous 中最后一条的 line。仅能补查一步。previous 为空或返回空结果时停止。'}
const baseInstructions=prompt+'\nprevious 是已附的历史依据列表，从近到远排列。如果提供了工具，可按需使用。只引用实际看到的原话。'

export function plan(scene,arm) {
  const history=accessible(scene)
  const count={inline2:2,hybrid:1,tool:0}[arm]
  const inline=history.slice(0,count)
  const available=history.slice(count)
  const input={...scene.request.input,previous:inline}
  const dynamicTools=arm==='inline2'?[]:[arm==='hybrid'?followUp:tool]
  const job=auditJob({baseInstructions,message:JSON.stringify(input),dynamicTools},available)
  return {scene,arm,job,inline,available}
}

// Use all six orders. For each scenario type rotate positions across topics.
const orders=[[0,1,2],[1,2,0],[2,0,1],[0,2,1],[2,1,0],[1,0,2]]
export const plans=scenes.flatMap((scene,i)=>{
  const order=orders[(i+Math.floor(i/6))%orders.length]
  return order.map(index=>plan(scene,arms[index]))
})
assert.equal(new Set(plans.map(p=>p.job.id)).size,plans.length)
export const run=(live=false)=>runAudit(plans,cache,live)
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run(process.argv.includes('--live'))
  console.log('validated',rows.size,'of',plans.length,'independent decisions')
}
