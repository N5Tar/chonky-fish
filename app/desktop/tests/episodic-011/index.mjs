import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { select,tokens } from '../episodic-010/algorithms/retrieve.mjs'
import { decide } from './algorithms/decide.mjs'

export function materialize(stories, row) {
  const entries = JSON.parse(row.reply.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'')).notes
  assert.equal(entries.length,stories.length)
  assert.equal(new Set(entries.map(r=>r.line)).size,stories.length)
  return entries.map(({line,topic,aliases,facets,fields})=>{
    const text = stories[line-1]
    assert.ok(Number.isInteger(line) && text && typeof topic==='string' && topic.trim())
    assert.ok(Array.isArray(aliases) && aliases.every(t=>typeof t==='string'))
    assert.ok(Array.isArray(fields) && fields.every(f=>typeof f==='string'))
    // Never return generated prose as a clue. Facets must be short source spans.
    const safe = {}
    for (const [key,val] of Object.entries(facets)) {
      if (['地点','星期','季节','场景'].includes(key) && typeof val==='string' &&
          val.length>=2 && val.length<=10 && text.includes(val)) safe[key]=val
    }
    return {id:'e'+line,source:'主人亲述',text,topic,title:topic,
      terms:[...new Set([topic,...aliases].filter(t=>t.length>=2 && t.length<=16))], facets:safe, fields}
  }).sort((a,b)=>a.id.localeCompare(b.id))
}

export function createExperiment(notes) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE VIRTUAL TABLE notes USING fts5(title,terms,body)')
  const add=db.prepare('INSERT INTO notes(rowid,title,terms,body) VALUES (?,?,?,?)')
  notes.forEach((r,i)=>add.run(i+1,...[r.title,r.terms.join(' '),r.text].map(x=>tokens(x).join(' '))))
  const selectRows=db.prepare('SELECT rowid,bm25(notes,3,2,1) AS bm FROM notes WHERE notes MATCH ? ORDER BY bm,rowid LIMIT 20')
  return {
    handle(job,{query},turn) {
      assert.ok(typeof query==='string' && query.trim())
      const visible=job.message.slice(0,turn+1).join(' ')
      const expr=tokens(visible+' '+query).map(w=>'"'+w+'"').join(' OR ')
      const pool=expr?selectRows.all(expr).map(r=>({value:notes[r.rowid-1],bm:r.bm})):[]
      const top=select(pool,visible,query).map(({id,source,title,text})=>({id,source,title,text}))
      const tri=decide(pool.map(r=>r.value),notes,visible,query)
      const baseline={kind:top.length?'record':'empty',records:top,reason:'rank'}
      const pick=job.arm==='top'?baseline:tri
      const result=result=>result.records.map(r=>r.id ?? r)
      return {records:pick.records,trace:{query,kind:pick.kind,reason:pick.reason,result:result(pick),
        top:result(baseline),tri:result(tri)}}
    },
    close(){db.close()},
  }
}
