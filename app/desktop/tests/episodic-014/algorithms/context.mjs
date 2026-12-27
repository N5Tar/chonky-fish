import { createEngine } from '../../episodic-013/algorithms/query.mjs'

const normalize = s=>s.replace(/(?:星期|礼拜)([一二三四五六日天])/gu,'周$1').replace(/周天/gu,'周日')
const compactDefaults = {field:'其他',season:'',weekday:'',place:''}

// The only history available to retrieval is the last two owner messages.
// Unknown spans cannot be invented by the model, even if present in an earlier tool result.
export function createContext(catalog) {
  const engine = createEngine(catalog)
  const facets = Object.entries({place:'地点',season:'季节',weekday:'星期'}).map(([key,facet])=>({
    key, values:[...new Set(catalog.map(n=>n.facets[facet]).filter(Boolean))],
  }))
  function handle(job,args,index) {
    const owner = job.message.slice(Math.max(0,index-2),index+1)
    const current = owner.at(-1)
    const reject = reason=>({records:[],trace:{args,reason,kind:'empty',found:null}})
    const params = job.arm==='compact' ? {...args,...compactDefaults} : {...args}
    const {subject,modifiers} = params
    const quoted = value=>typeof value==='string' && value.length && owner.some(s=>s.includes(value))
    if (!quoted(subject) || !Array.isArray(modifiers) || !modifiers.every(quoted) ||
        facets.some(({key})=>params[key]!=='' && !quoted(params[key]))) return reject('span')

    const previous = owner.slice(0,-1).reverse()
    const inherited = !current.includes(subject)
    const clues = inherited ? [subject] : []
    const excluded = new Set(modifiers.map(normalize))
    for (const {key,values} of facets) {
      const present = s=>values.filter(v=>normalize(s).includes(v) && !excluded.has(v))
      if (params[key]) params[key] = normalize(params[key])
      // A new explicit dimension supersedes earlier mentions. Never inherit a
      // different subject's constraints except for an explicit reference to the same place.
      if (present(current).length || params[key] && normalize(current).includes(params[key])) continue
      if (!inherited && !(key==='place' && /同一?个地方|同一地点|原地/u.test(current))) continue
      for (const s of previous) {
        const matches = present(s)
        if (!matches.length) continue
        clues.push(...matches)
        break
      }
    }
    const message = normalize([current,...clues].join(' '))
    // Prior modifiers that have already been dropped are not part of the reconstructed question.
    params.modifiers = modifiers.map(normalize).filter(v=>message.includes(v))
    params.subject = normalize(subject)
    const result = engine.search('roles',message,params)
    const {records,kind} = result
    const found = records[0]?.id ?? records[0] ?? null
    return {records,trace:{args,message,kind,found,reason:result.reason ?? null}}
  }
  return {handle,close:engine.close}
}
