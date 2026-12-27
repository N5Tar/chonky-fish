import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { archive,runSeries } from '../episodic-018/run.mjs'
import { messages,phases } from './scenes.mjs'
import { probes,tested } from './criteria.mjs'

const cache=archive(new URL('../../../../.ai/episodic-019/',import.meta.url))
export const {present,read,save}=cache
const stages=phases.map(p=>tested.includes(p)?p:null)
const revision=['../episodic-018/algorithms/active.mjs','../episodic-018/run.mjs','criteria.mjs','scenes.mjs']
  .map(p=>readFileSync(new URL(p,import.meta.url),'utf8'))
export const run=options=>runSeries({messages,probes,stages,cache,revision},options)

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const result=await run({write:process.argv.includes('--live-writes'),recall:process.argv.includes('--live-replies')})
  console.log('validated writes',result.writes.length,'of',messages.length*stages.length,
    'replies',tested.flatMap(p=>result[p]).length,'of',tested.length*probes.length)
}
