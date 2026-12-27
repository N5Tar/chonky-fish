import { createExperiment } from '../../episodic-015/algorithms/event.mjs'

const directions = {丢失:'找回',购买:'维修'}
// Limited to an explicit source clause preceding the target event. Never infer
// temporal links from the occurrence of a date or a nearby note alone.
function sourceClause(text,today) {
  const match = /^(.*?)(丢|买)(?:了|过)?的/u.exec(text)
  if (!match) return null
  const [,prefix,verb] = match
  const action = verb==='丢'?'丢失':'购买'
  const value = prefix.replace(/^(?:我说的是|我想问的是|我)?(?:在)?/u,'')
  let date,place
  if (['昨天','前天','今天'].includes(value)) {
    const d = new Date(today+'T00:00:00Z')
    d.setUTCDate(d.getUTCDate()-['今天','昨天','前天'].indexOf(value))
    date=d.toISOString().slice(0,10)
  } else if (['上个月','上月','本月','这个月'].includes(value)) {
    const d = new Date(today.slice(0,7)+'-01T00:00:00Z')
    if (value.startsWith('上')) d.setUTCMonth(d.getUTCMonth()-1)
    date=d.toISOString().slice(0,7)
  } else place=value
  return {span:match[0],value,action,date,place}
}

export function createRelations({catalog,today,links,parts}) {
  const baseline = createExperiment(catalog,today)
  const byId = new Map(catalog.map(n=>[n.id,n]))
  const locations = [...new Set(catalog.map(n=>n.facets.地点).filter(Boolean))]
  function targets(clause,rest) {
    const places = locations.filter(v=>rest.includes(v))
    const ids = new Set()
    for (const {from,to,confirmed} of links) {
      const a = byId.get(from), b = byId.get(to)
      if (confirmed!==true || !a || !b || !a.entity || a.entity!==b.entity ||
          a.topic!==b.topic || a.action!==clause.action || b.action!==directions[a.action] ||
          !a.date || !b.date || a.date>b.date) continue
      if (clause.date ? !a.date.startsWith(clause.date) : !clause.place || clause.place!==a.facets.地点) continue
      if (places.length && !places.includes(b.facets.地点)) continue
      ids.add(to)
    }
    return ids
  }
  function handle(job,args,index) {
    const original = {...job,arm:'event'}
    const text = job.message[index]
    const clause = sourceClause(text,today)
    const part = parts.find(p=>text.includes(p.part))
    const plain = ()=>baseline.handle(original,args,index)
    if (job.arm==='flat' || (!clause && !part)) return plain()
    const reject = reason=>({records:[],trace:{args,kind:'empty',found:null,reason}})
    if (part && clause) return reject('combined-unsupported')
    let ids,action,route
    const params = {...args}
    if (part) {
      route='part'
      action=part.action
      const places = locations.filter(v=>text.includes(v) && !args.modifiers.includes(v))
      ids=new Set(part.evidence.filter(id=>{
        const note=byId.get(id)
        return note?.topic===part.whole && note.action===action &&
          (!places.length || places.includes(note.facets.地点))
      }))
      // Add a candidate only for an attested operation. Do not make the part a permanent alias.
      if (!args.action || !text.includes(args.action)) return reject('part-action')
      if (!args.subject || !(part.part.includes(args.subject) || args.subject.includes(part.part))) return reject('part-subject')
      params.terms=[part.whole,...args.terms].slice(0,5)
    } else {
      route='event'
      action=directions[clause.action]
      const rest=text.slice(clause.span.length)
      ids=targets(clause,rest)
      // Only source spans are consumed by the join. Do not invent equivalent
      // dates, discard present target constraints or pass relation IDs to GPT.
      original.message=job.message.slice()
      original.message[index]=rest
      const keep=v=>!clause.span.includes(v) || rest.includes(v)
      if (params.place && !keep(params.place)) params.place=''
      params.time=params.time.filter(keep)
      params.modifiers=params.modifiers.filter(keep)
    }
    if (!ids.size) return reject('unlinked')
    const projected = catalog.map(n=>ids.has(n.id)?n:{...n,terms:[],topic:''})
    const scoped = createExperiment(projected,today)
    try {
      const {records,trace}=scoped.handle(original,params,index)
      if (trace.parsed?.action!==action) return reject('operation')
      return {records,trace:{...trace,args,route,eligible:[...ids]}}
    } finally {scoped.close()}
  }
  return {handle,close:baseline.close}
}
