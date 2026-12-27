import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { archive } from '../episodic-018/run.mjs'
import { runAudit } from '../episodic-022/run.mjs'
import { plan } from '../episodic-023/run.mjs'
import { scenarios } from './scenes.mjs'

const cache=archive(new URL('../../../../.ai/episodic-024/',import.meta.url))
const orders=[[0,1,2],[1,2,0],[2,0,1],[0,2,1],[2,1,0],[1,0,2]]
export const plans=scenarios.flatMap((group,i)=>orders[(i+Math.floor(i/6))%6].map(index=>{
  const scene=group[index]
  return {...plan(scene,'inline2'),arm:scene.arm}
}))
assert.equal(new Set(plans.map(p=>p.job.id)).size,plans.length)
export const run=(live=false)=>runAudit(plans,cache,live)
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run(process.argv.includes('--live'))
  console.log('validated',rows.size,'of',plans.length,'decisions')
}
