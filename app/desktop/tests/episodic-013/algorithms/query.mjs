import { build } from '../../episodic-012/algorithms/search.mjs'
import { decide } from '../../episodic-011/algorithms/decide.mjs'

export const fields = ['人物','名字','颜色','价格','日期','时刻','其他']
const empty = reason => ({kind:'empty', records:[], topics:[], reason})
const list = (values,max) => Array.isArray(values) && values.length<=max &&
  values.every(v=>typeof v==='string' && v.trim()===v && v.length>0 && v.length<=30)

export function createEngine(catalog) {
  const engine = build(catalog)
  const exact = words => new Set(catalog.filter(n=>n.terms.some(t=>words.includes(t))).map(n=>n.topic))
  const dimensions = {place:'地点',season:'季节',weekday:'星期'}
  const known = new Set(catalog.flatMap(n=>Object.values(n.facets)))

  function search(arm,message,args) {
    if (!list(args?.terms,5)) return empty('terms')
    if (arm==='words') return engine.search(message,args.terms,[],'B')
    const {subject,field,modifiers} = args
    if (!list([subject],1) || !message.includes(subject) || !fields.includes(field) ||
        !list(modifiers,4) || !modifiers.every(v=>message.includes(v))) return empty('span')
    const limits = []
    for (const [key,facet] of Object.entries(dimensions)) {
      const v = args[key]
      if (v==='') continue
      if (!list([v],1) || !message.includes(v) || modifiers.includes(v)) return empty('condition')
      limits.push([facet,v])
    }
    // Leave unclassified words in place for the original host-side checks. Only a
    // unique, literal facet value may be masked, never an arbitrary substring.
    let visible = message
    for (const v of modifiers) {
      if (known.has(v) && message.indexOf(v)===message.lastIndexOf(v)) visible=visible.replace(v,' ')
    }
    const direct = exact([subject])
    const candidates = direct.size ? direct : exact(args.terms)
    const resolve = (docs,topic) => {
      const pool = docs.filter(n=>limits.every(([key,value])=>n.facets[key]===value))
      const result = decide(pool,catalog,visible,topic)
      if (field!=='其他' && result.records.length && !pool.some(n=>n.fields.includes(field))) return empty('field')
      return result
    }
    return engine.rank(message,candidates,resolve,()=>1)
  }

  function handle(job,args) {
    const pick = search(job.arm,job.message,args)
    const {records,kind,topics} = pick
    const found = records[0]?.id ?? records[0]?.values ?? null
    return { records, trace:{args,kind,topics,found,reason:pick.reason ?? null} }
  }
  return {search,handle,close:engine.close}
}
