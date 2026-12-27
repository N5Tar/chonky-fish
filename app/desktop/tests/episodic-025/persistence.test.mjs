import assert from 'node:assert/strict'
import { execFile,spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync,readFileSync,readdirSync,rmSync,unlinkSync,appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createReader } from '../episodic-018/run.mjs'
import { groups } from '../episodic-020/scenes.mjs'
import { access,indexPath,seed } from './store.mjs'

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'fish-025-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  seed(root,groups.flat())
  return root
}
function child(root,change,stop) {
  const code=`
    import {access} from './store.mjs'
    const [root,change,stop]=process.argv.slice(1)
    const {events}=access(root,JSON.parse(change),stage=>{
      if (stage===stop) process.exit(71)
    })
    console.log(JSON.stringify(events))
  `
  const r=spawnSync(process.execPath,['--input-type=module','-e',code,root,JSON.stringify(change??null),stop??''],{
    cwd:new URL('.',import.meta.url),encoding:'utf8',windowsHide:true,timeout:5000,
  })
  assert.equal(r.status,stop?71:0,r.stderr)
  if (!stop) return JSON.parse(r.stdout)
}
function ask(events,place) {
  const reader=createReader(events)
  try {
    return reader.handle({message:place+'丢的雨伞是谁帮我找回来的？'},
      {subject:'雨伞',terms:['雨伞'],action:'找回',field:'人物',place:'',time:[],modifiers:[place]}).records.map(r=>r.id)
  } finally {reader.close()}
}
const update=(revision,op,prior)=>({line:121,revision,op,prior,basis:800+revision})
function indexed(root) {
  const db=new DatabaseSync(indexPath(root),{readOnly:true})
  try {return db.prepare('SELECT prior FROM links WHERE line=121').get()?.prior}
  finally {db.close()}
}

test('025 missing material preserves trust, disputed association stays hidden after restart and rebuild',t=>{
  const root=fixture(t)
  const before=access(root,update(1,'unavailable'))
  assert.equal(before.docs.get(121).revision,1)
  assert.deepEqual(ask(before.events,'北门'),['e121'])
  const disputed=access(root,update(1,'challenge'))
  assert.equal(disputed.docs.get(121).status,'disputed')
  assert.equal(disputed.docs.get(121).event.prior,112)
  assert.equal(indexed(root),0)
  unlinkSync(indexPath(root))
  const restarted=child(root)
  assert.deepEqual(restarted,disputed.events)
  assert.deepEqual(ask(restarted,'北门'),[])
  assert.equal(restarted.find(e=>e.line===121).person,'小雨')
  assert.equal(restarted.find(e=>e.line===112).place,'北门')
  assert.equal(indexed(root),0)
  assert.deepEqual(ask(child(root,update(2,'confirm',112)),'北门'),['e121'])
  assert.equal(access(root).docs.get(121).event.basis,802)
  assert.throws(()=>access(root,update(1,'withdraw')),/Stale/)
})

test('025 same-value confirmation, correction, undo and withdrawal never reuse a revision',t=>{
  const root=fixture(t)
  const same=access(root,update(1,'confirm',112)).docs.get(121)
  assert.equal(same.event.basis,801)
  assert.equal(same.revision,2)
  const corrected=access(root,update(2,'confirm',111))
  assert.deepEqual(ask(corrected.events,'南园'),['e121'])
  assert.deepEqual(ask(corrected.events,'北门'),[])
  const back=child(root,update(3,'undo'))
  assert.deepEqual(ask(back,'北门'),['e121'])
  assert.equal(access(root).docs.get(121).revision,4)
  assert.throws(()=>access(root,update(2,'withdraw')),/Stale/)
  assert.throws(()=>access(root,update(4,'confirm',113)),/incompatible/)
  access(root,update(4,'withdraw'))
  assert.deepEqual(ask(child(root),'北门'),[])
  assert.throws(()=>access(root,update(5,'undo')),/reversible/)
  assert.deepEqual(access(root).docs.get(121).history,[])
  assert.deepEqual(ask(access(root,update(5,'confirm',111)).events,'南园'),['e121'])
})

test('025 interrupted commit recovers from Markdown rather than stale SQLite',t=>{
  const root=fixture(t)
  child(root,update(1,'confirm',111),'files-written')
  assert.equal(indexed(root),112)
  const events=child(root)
  assert.equal(indexed(root),111)
  assert.deepEqual(ask(events,'北门'),[])
  assert.deepEqual(ask(events,'南园'),['e121'])
  assert.throws(()=>access(root,update(1,'withdraw')),/Stale/)
})

test('025 forgetting a source survives interruption and blocks old links, undo and late jobs',t=>{
  const root=fixture(t)
  child(root,{line:112,revision:1,op:'forget'},'forget-pending')
  const events=child(root)
  assert.equal(events.length,21)
  assert.deepEqual(ask(events,'北门'),[])
  assert.equal(indexed(root),0)
  assert.throws(()=>access(root,update(1,'confirm',112)),/Stale/)
  assert.throws(()=>access(root,update(2,'confirm',112)),/incompatible/)
  assert.throws(()=>access(root,update(2,'undo')),/reversible/)
  assert.equal(access(root).docs.get(121).event.person,'小雨')
  access(root,{line:121,revision:2,op:'forget'})
  unlinkSync(indexPath(root))
  assert.ok(!child(root).some(e=>[121,112].includes(e.line)))
  const dir=join(root,'episodes')
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir,name),'utf8'),/北门|小雨/)
})

test('025 forgetting an older source cannot restore it through history',t=>{
  const root=fixture(t)
  access(root,update(1,'confirm',111))
  access(root,{line:112,revision:1,op:'forget'})
  const current=access(root)
  assert.deepEqual(ask(current.events,'南园'),['e121'])
  assert.deepEqual(current.docs.get(121).history,[])
  assert.throws(()=>access(root,update(3,'undo')),/reversible/)
})

test('025 conflicting manual edits cannot fall back to a cached answer',t=>{
  const root=fixture(t)
  const dir=join(root,'episodes')
  const name=readdirSync(dir).find(f=>f.startsWith('找回-雨伞-'))
  assert.match(readFileSync(join(dir,name),'utf8'),/小雨在前台找回了雨伞/)
  appendFileSync(join(dir,name),'不确定是哪把。')
  assert.throws(()=>access(root),/edited body/)
})

test('025 two processes submitting the same revision cannot both commit',async t=>{
  const root=fixture(t)
  const code=`
    import {access} from './store.mjs'
    const [root,change]=process.argv.slice(1)
    try {
      access(root,JSON.parse(change))
      console.log('committed')
    } catch (err) {
      if (!err.message.includes('Stale or missing event')) throw err
      console.log('stale')
    }
  `
  const attempts=await Promise.allSettled([update(1,'confirm',111),update(1,'withdraw')].map(change=>
    promisify(execFile)(process.execPath,['--input-type=module','-e',code,root,JSON.stringify(change)],{
      cwd:new URL('.',import.meta.url),windowsHide:true,timeout:5000,
    })))
  const results=attempts.map(r=>{
    if (r.status==='rejected') throw r.reason
    return r.value.stdout.trim()
  })
  assert.deepEqual([...results].sort(),['committed','stale'])
  const doc=access(root).docs.get(121)
  assert.equal(doc.revision,2)
  assert.equal(doc.event.prior,results[0]==='committed'?111:0)
  assert.equal(indexed(root),doc.event.prior)
})
