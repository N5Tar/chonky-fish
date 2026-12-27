// Temporary synthetic libraries only. No product paths or real chat access.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeReferences,revise,validate,visible } from './algorithms/relation.mjs'

export const indexPath=root=>join(root,'lookup.sqlite')
const folder=root=>join(root,'episodes')
const pending=root=>join(root,'forget.json')
const scratch=root=>join(root,'pending.tmp')
function file(root,{event,id}) {
  assert.match(id,/^[a-f0-9]{12}$/)
  assert.match(event.topic,/^[\p{L}\p{N}]{1,32}$/u)
  assert.ok(['购买','丢失','找回','维修'].includes(event.action))
  return join(folder(root),event.action+'-'+event.topic+'-'+id+'.md')
}
function encode(doc) {
  const {event:e,status}=doc
  const description=e.date+'，'+(e.person||'我')+'在'+e.place+e.action+'了'+e.topic+'。'
  const label={active:'已确认',unknown:'未确认',disputed:'存疑',withdrawn:'已撤回'}
  const relation=e.person?'\n\n物品关联：'+label[status]+'。':''
  return '---\n'+JSON.stringify(doc)+'\n---\n'+description+relation+'\n'
}
function replace(root,path,data) {
  writeFileSync(scratch(root),data,{flag:'wx',flush:true})
  renameSync(scratch(root),path)
}
function readFile(path) {
  const stat=lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink===1)
  return readFileSync(path,'utf8')
}
function load(root) {
  const docs=new Map()
  for (const name of readdirSync(folder(root))) {
    const path=join(folder(root),name)
    const data=readFile(path)
    const doc=JSON.parse(data.split('\n',2)[1])
    assert.ok(path===file(root,doc) && data===encode(doc),'Unexpected file or edited body')
    assert.ok(!docs.has(doc.event.line),'Duplicate event')
    docs.set(doc.event.line,doc)
  }
  return docs
}
function validateAll(docs) {
  const events=new Map([...docs].map(([line,doc])=>[line,doc.event]))
  for (const doc of docs.values()) validate(doc,events)
}
function finishForget(root,docs) {
  const {line}=JSON.parse(readFile(pending(root)))
  assert.ok(Number.isSafeInteger(line) && line>0)
  for (const [key,doc] of docs) {
    const next=removeReferences(doc,line)
    if (next!==doc) {
      replace(root,file(root,doc),encode(next))
      docs.set(key,next)
    }
  }
  if (docs.has(line)) {
    unlinkSync(file(root,docs.get(line)))
    docs.delete(line)
  }
}

// Full reconciliation on each open is deliberate for this small prototype.
// A committed file is authoritative even if the SQLite transaction was lost.
export function access(root,change,checkpoint=()=>{}) {
  assert.ok(lstatSync(folder(root)).isDirectory())
  const db=new DatabaseSync(indexPath(root))
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE')
    if (existsSync(scratch(root))) unlinkSync(scratch(root))
    const docs=load(root)
    if (existsSync(pending(root))) finishForget(root,docs)
    validateAll(docs)
    if (change) {
      const doc=docs.get(change.line)
      assert.ok(doc && doc.revision===change.revision,'Stale or missing event')
      if (change.op==='forget') {
        replace(root,pending(root),JSON.stringify({line:doc.event.line}))
        checkpoint('forget-pending')
        finishForget(root,docs)
      } else {
        const next=revise(doc,change)
        docs.set(change.line,next)
        validateAll(docs)
        if (next!==doc) replace(root,file(root,doc),encode(next))
      }
      checkpoint('files-written')
    }
    validateAll(docs)
    db.exec('CREATE TABLE IF NOT EXISTS links(line INTEGER PRIMARY KEY, revision INTEGER, prior INTEGER); DELETE FROM links')
    const put=db.prepare('INSERT INTO links VALUES (?,?,?)')
    for (const doc of docs.values()) put.run(doc.event.line,doc.revision,visible(doc).prior)
    const events=db.prepare('SELECT line,prior FROM links ORDER BY line').all()
      .map(({line,prior})=>({...visible(docs.get(line)),prior}))
    db.exec('COMMIT')
    if (existsSync(pending(root))) unlinkSync(pending(root))
    return {events,docs}
  } finally {db.close()}
}

export function seed(root,events) {
  mkdirSync(folder(root))
  for (const e of events) {
    const doc={id:randomUUID().slice(-12),revision:1,event:{...e,basis:e.basis??e.line},
      status:e.prior?'active':'unknown',history:[]}
    replace(root,file(root,doc),encode(doc))
  }
  return access(root)
}
