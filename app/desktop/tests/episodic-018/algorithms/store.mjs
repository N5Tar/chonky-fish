const direction = {丢失:'找回',购买:'维修'}
const results = new Set(Object.values(direction))
const quote = (text,s)=>typeof s==='string' && s.trim()===s && s.length>0 && s.length<=24 && text.includes(s)
export function apply(previous,owner,reply) {
  const state = structuredClone(previous)
  const rejected = []
  let json
  try {
    json=JSON.parse(reply.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''))
  } catch {return {state,rejected:['json']}}
  if (!Array.isArray(json?.events) || !Array.isArray(json?.updates)) return {state,rejected:['shape']}
  const rows = new Map(owner.map(m=>[m.line,m]))
  const get = id=>state.find(e=>e.line===id)
  function associate(event,proposal,m) {
    // On a replacement, drop the stale edge first. Never guess from recency.
    event.prior=0
    event.basis=m.line
    if (proposal.prior===0) return
    const old=get(proposal.prior)
    if (!old || old.topic!==event.topic || old.date>event.date || direction[old.action]!==event.action ||
        !quote(m.text,proposal.clue) || ![old.place,old.detail].includes(proposal.clue) ||
        state.some(other=>other!==old && other.topic===old.topic && other.action===old.action &&
          [other.place,other.detail].includes(proposal.clue))) {
      rejected.push('link-'+m.line)
      return
    }
    event.prior=old.line
  }
  for (const p of json.events) {
    const m=rows.get(p?.line)
    if (!m || get(m.line) || !quote(m.text,p.topic) || !quote(m.text,p.place) ||
        !(Object.hasOwn(direction,p.action) || results.has(p.action)) ||
        (results.has(p.action)?!quote(m.text,p.person):p.person!=='') ||
        (p.detail!=='' && !quote(m.text,p.detail)) ||
        !(p.date===m.date && m.text.includes('今天'))) {
      rejected.push('event-'+p?.line)
      continue
    }
    const {line,topic,place,action,date,person,detail}=p
    const event={line,topic,place,action,date,person,detail,prior:0}
    state.push(event)
    if (results.has(action)) associate(event,p,m)
  }
  for (const p of json.updates) {
    const m=rows.get(p?.line), target=get(p?.target)
    if (!m || !target || !results.has(target.action) || !m.text.includes(target.person) ||
        !m.text.includes(target.topic) || !previous.some(e=>e.line===target.line)) {
      rejected.push('update-'+p?.line)
      continue
    }
    associate(target,p,m)
  }
  return {state,rejected}
}

// Project only current facts into the 016 index. Old descriptions containing
// incorrect antecedents and the raw source quotes are never tool output.
export function materialize(events,today) {
  const catalog=[], links=[]
  for (const e of events) {
    const source=events.find(n=>n.line===e.prior)
    const id='e'+e.line
    const linked=source && source.topic===e.topic && source.date<=e.date && direction[source.action]===e.action
    if (linked) links.push({from:'e'+source.line,to:id,confirmed:true})
    const text=e.date+'在'+e.place+'，'+(results.has(e.action)?
      e.person+(e.action==='找回'?'帮我找回了':'帮我修好了'):'我'+e.action+'了')+e.topic+'。'
    catalog.push({id,title:e.topic,topic:e.topic,terms:[e.topic],source:'主人亲述',text,
      entity:'item-'+(linked?source.line:e.line),date:e.date,action:e.action,facets:{地点:e.place},
      fields:results.has(e.action)?['人物','名字']:[]})
  }
  return {catalog,links,parts:[],today}
}
