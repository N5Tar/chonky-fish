// Post-hoc diagnostics on saved first calls only. No additional model requests.
import { isDeepStrictEqual as same } from 'node:util'
import { createContext } from './algorithms/context.mjs'
import { catalog, scenes } from './scenes.mjs'
import { jobs, read, verify } from './run.mjs'

const engine = createContext(catalog)
const rows = new Map()
for (const job of jobs) {
  const row = read(job.id)
  verify(engine,job,row)
  rows.set(job.id,row.turns)
}
const omitTime = {weekday:'',season:''}
const variants = {
  full: a=>a,
  minusTime: a=>({...a,...omitTime}),
  minusPlace: a=>({...a,place:''}),
  minusField: a=>({...a,field:'其他'}),
  compact: a=>({...a,...omitTime,place:'',field:'其他'}),
  // Prioritize a currently repeated event location over an old modifier of the same spelling.
  currentPlace: (a,text)=>({...a,modifiers:a.modifiers.filter(v=>v!==a.place || !text.includes(v))}),
  // Deliberately permissive diagnostic to count both recoveries and collateral matches.
  substring: a=>{
    const words = [a.subject,...a.terms]
    const topics = catalog.filter(n=>n.terms.some(t=>words.some(w=>w.includes(t)))).map(n=>n.topic)
    return {...a,terms:[...new Set([...topics,...a.terms])].slice(0,5)}
  },
}
try {
  for (const [name,change] of Object.entries(variants)) {
    const gains=[], losses=[], wrong=[]
    let total=0, passed=0
    for (const {id,turns} of scenes) {
      const job = jobs.find(j=>j.id===id+'-full')
      for (const [i,{group,message,target}] of turns.entries()) {
        if (group==='chat') continue
        total++
        const call = rows.get(job.id)[i].calls[0]
        if (!call) continue
        const {trace} = engine.handle(job,change(call.args,message),i)
        const before = same(call.found,target)
        const after = same(trace.found,target)
        const label = id+'.'+(i+1)
        if (after) passed++
        if (!after && trace.found!==null) wrong.push(label)
        if (!before && after) gains.push(label)
        if (before && !after) losses.push(label)
      }
    }
    console.log(name,JSON.stringify({passed,total,gains,losses,wrong}))
  }
} finally {engine.close()}
