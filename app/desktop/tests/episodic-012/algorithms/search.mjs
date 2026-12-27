// 012. Only topic candidate sources differ. Never use a vector score to order final results.
import { DatabaseSync } from 'node:sqlite'
import { tokens } from '../../episodic-010/algorithms/retrieve.mjs'
import { decide } from '../../episodic-011/algorithms/decide.mjs'

export const arms=['A','B','C','D']
export function build(catalog) {
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE VIRTUAL TABLE notes USING fts5(topic,aliases,body)')
  const add=db.prepare('INSERT INTO notes(rowid,topic,aliases,body) VALUES(?,?,?,?)')
  const byTopic=new Map()
  for(const [i,r] of catalog.entries()){
    add.run(i+1,...[r.topic,r.terms.join(' '),r.text].map(t=>tokens(t).join(' ')))
    if(!byTopic.has(r.topic))byTopic.set(r.topic,[])
    byTopic.get(r.topic).push(r)
  }
  const stmt=db.prepare('SELECT rowid,bm25(notes,3,2,1) AS bm FROM notes WHERE notes MATCH ?')
  function match(text){
    return new Set(catalog.filter(n=>n.terms.some(t=>text.includes(t))).map(n=>n.topic))
  }
  function search(message,aliases,scores,arm,threshold=0.60){
    const exact=match(message)
    const agent=['B','D'].includes(arm)?match(aliases.join(' ')):new Set()
    const vector=new Set(['C','D'].includes(arm)?scores.filter(([,s])=>s>=threshold).map(([topic])=>topic):[])
    const candidates=exact.size?exact:new Set([...agent,...vector])
    return rank(message,candidates,(docs,topic)=>decide(docs,catalog,message,topic),
      topic=>Number(agent.has(topic))+Number(vector.has(topic)))
  }
  // 013 supplies its own grounded topic candidates and filters, sharing the same final ordering.
  function rank(message,candidates,resolve,support){
    const none={kind:'empty',records:[],topics:[...candidates]}
    if(!candidates.size)return none
    const expr=tokens(message).map(w=>'"'+w+'"').join(' OR ')
    const bm=new Map((expr?stmt.all(expr):[]).map(r=>[catalog[r.rowid-1].id,r.bm]))
    const options=[]
    for(const topic of candidates){
      const docs=byTopic.get(topic)
      const decision=resolve(docs,topic)
      if(!decision.records.length)continue
      const result=decision.records[0]
      const relevant=result.id?docs.filter(n=>n.id===result.id):docs
      const best=Math.min(...relevant.map(n=>bm.get(n.id)??0))
      options.push({...decision,topic,best,votes:support(topic)})
    }
    options.sort((x,y)=>y.votes-x.votes || x.best-y.best)
    const [first,next]=options
    if(!first || (next && next.votes===first.votes && next.best===first.best))return none
    return {topics:[...candidates],topic:first.topic,kind:first.kind,records:first.records}
  }
  return {search,rank,close(){db.close()}}
}
