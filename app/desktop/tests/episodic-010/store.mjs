import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tokens, select } from './algorithms/retrieve.mjs'

function pathFor(root, r) {
  assert.match(r.id, /^[a-f0-9]{12}$/)
  const stem = r.title.replace(/[^\p{L}\p{N}-]/gu,'').slice(0,32)
  return join(root, '经历-' + stem + '-' + r.id + '.md')
}
function validate(r) {
  assert.ok(typeof r.title === 'string' && r.title.trim() && r.title.length <= 40)
  assert.ok(typeof r.text === 'string' && r.text.trim() && r.text.length <= 300)
  assert.ok(Array.isArray(r.terms) && r.terms.length <= 20 && r.terms.every(t => typeof t === 'string' && t.trim() && t.length <= 30))
  assert.ok(Number.isSafeInteger(r.revision) && r.revision > 0)
  assert.equal(r.source, '主人亲述')
}
export function load(root) {
  assert.ok(lstatSync(root).isDirectory())
  const records = readdirSync(root).sort().map(file => {
    const path = join(root,file)
    const stat = lstatSync(path)
    assert.ok(stat.isFile() && stat.nlink === 1 && file.endsWith('.md'))
    const [, meta, text] = readFileSync(path,'utf8').match(/^---\n([^\n]+)\n---\n([\s\S]+)\n$/)
    const r = { ...JSON.parse(meta), text }
    validate(r)
    assert.equal(pathFor(root,r),path)
    return r
  })
  assert.equal(new Set(records.map(r => r.id)).size, records.length)
  return records.sort((a,b) => a.id.localeCompare(b.id))
}

// Input is untrusted. Only the host chooses IDs for additions and paths for all actions.
export function plan(records, changes, chat, makeId) {
  assert.ok(Array.isArray(changes) && changes.length <= 32)
  const previous = new Map(records.map(r => [r.id,r]))
  const next = new Map(previous), touched = new Set()
  for (const c of changes) {
    assert.ok(['add','replace','remove'].includes(c.op))
    assert.ok(Array.isArray(c.lines) && c.lines.length && c.lines.every(i => Number.isInteger(i) && i >= 1 && i <= chat.length))
    const id = c.op === 'add' ? makeId() : c.id
    assert.ok(!touched.has(id) && (c.op === 'add' ? !previous.has(id) : previous.has(id)))
    touched.add(id)
    if (c.op === 'remove') {
      assert.ok(c.lines.some(i => /忘掉|删除|忘记/.test(chat[i-1])))
      next.delete(id)
    } else {
      const r = { id, revision:(previous.get(id)?.revision || 0)+1, title:c.title,
        terms:c.terms, source:'主人亲述', text:c.text }
      validate(r)
      next.set(id,r)
    }
  }
  return [...next.values()].sort((a,b) => a.id.localeCompare(b.id))
}

// Only used with this experiment's private synthetic library. No real home access.
export function save(root, before, after) {
  assert.deepEqual(load(root),before)
  const keep = new Set(after.map(r => pathFor(root,r)))
  for (const r of after) {
    const { text,...fields } = r
    const path = pathFor(root,r)
    writeFileSync(path+'.tmp','---\n'+JSON.stringify(fields)+'\n---\n'+text+'\n',{flag:'wx'})
    renameSync(path+'.tmp',path)
  }
  for (const prior of before) {
    const path = pathFor(root,prior)
    if (!keep.has(path)) unlinkSync(path)
  }
  assert.deepEqual(load(root),after)
}
export function rebuild(records) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE VIRTUAL TABLE notes USING fts5(title,terms,body)')
  const insert = db.prepare('INSERT INTO notes(rowid,title,terms,body) VALUES(?,?,?,?)')
  records.forEach((r,i) => insert.run(i+1,...[r.title,r.terms.join(' '),r.text].map(x => tokens(x).join(' '))))
  const stmt = db.prepare('SELECT rowid,bm25(notes,3,2,1) AS bm FROM notes WHERE notes MATCH ? ORDER BY bm,rowid LIMIT 20')
  return {
    search(message,query) {
      const expr = tokens(message+' '+query).map(s => '"'+s+'"').join(' OR ')
      if (!expr) return []
      const pool = stmt.all(expr).map(r => ({value:records[r.rowid-1], bm:r.bm}))
      return select(pool,message,query).map(({id,title,text,source}) => ({id,title,text,source}))
    },
    close() { db.close() },
  }
}
