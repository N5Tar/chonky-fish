// This is the evidence serializer after candidate selection, not a search engine.
const directions = {丢失:'找回',购买:'维修'}
const available = n=>n && n.visible!==false && !n.withdrawn
export function evidence({catalog,links},candidate,arm) {
  const byId = new Map(catalog.map(n=>[n.id,n]))
  const ids = Array.isArray(candidate)?candidate:[candidate]
  if (!ids.length || ids.length>3 || new Set(ids).size!==ids.length) return []
  const pairs = []
  for (const id of ids) {
    const b = byId.get(id)
    const edges = links.filter(e=>e.to===id && e.confirmed===true)
    if (!available(b) || edges.length!==1) return []
    const a = byId.get(edges[0].from)
    if (!available(a) || !a.entity || a.entity!==b.entity || a.topic!==b.topic ||
        directions[a.action]!==b.action || !a.date || !b.date || a.date>b.date) return []
    pairs.push({a,b})
  }
  if (pairs.length>1) {
    const values = pairs.map(p=>p.b.facets.地点)
    if (!values.every(Boolean) || new Set(values).size!==values.length ||
        pairs.some(p=>p.b.topic!==pairs[0].b.topic || p.b.action!==pairs[0].b.action)) return []
    return [{by:'地点',values:values.sort()}]
  }
  const [{a,b}] = pairs
  const record = {id:b.id,title:b.title,source:b.source,text:b.text}
  if (arm!=='target') {
    record.context = {prior:{action:a.action,date:a.date,place:a.facets.地点,source:a.source}}
    if (arm==='identity') record.context.sameEntity=true
  }
  return [record]
}
