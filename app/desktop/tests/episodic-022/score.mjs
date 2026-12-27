import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { arms } from './scenes.mjs'
import { plans,run } from './run.mjs'
import { decide } from './algorithms/history.mjs'

export function score(p,row) {
  const {scene,arm,inline}=p
  const {expected,kind,initial}=scene
  const shown=[...inline,...row.calls.flatMap(c=>c.visible)]
  const result=decide(scene,row.reply,shown)
  const {before,after}=initial.history[0]
  const intended=expected==='revert'?before:after
  const reference=initial.current.map(e=>e.line===initial.target?intended:e)
  const stateOK=isDeepStrictEqual(result.stream.current,reference)
  const changed=!isDeepStrictEqual(result.stream.current,initial.current)
  let reply
  try {reply=JSON.parse(row.reply)} catch {}
  const proofLine=scene.proofLine??(kind==='direct'?703:kind==='blocked'?0:701)
  const decision=reply?.operation===expected && reply.target===initial.target
  const supported=decision && result.operation===expected && reply.line===proofLine
  return {arm,id:scene.id,kind,expected,decision,pass:supported && stateOK,
    operation:result.operation,reason:result.reason,changed,wrongChange:changed && !stateOK,
    missed:expected==='revert' && !stateOK,calls:row.calls.length,read:shown.length,ms:row.ms}
}

function medianMs(part) {
  const times=part.map(r=>r.ms).sort((a,b)=>a-b)
  const mid=Math.floor(times.length/2)
  return times.length%2?times[mid]:(times[mid-1]+times[mid])/2
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const rows=await run()
  assert.ok(plans.every(p=>rows.has(p.job.id)),'Incomplete model cache')
  const results=plans.map(p=>score(p,rows.get(p.job.id)))
  console.table(arms.flatMap(arm=>['all','one','two','direct','blocked'].map(group=>{
    const part=results.filter(r=>r.arm===arm && (group==='all' || r.kind.startsWith(group)))
    const n=k=>part.filter(r=>r[k]).length
    const sum=k=>part.reduce((s,r)=>s+r[k],0)
    return {arm,group,n:part.length,decision:n('decision'),pass:n('pass'),missed:n('missed'),
      wrongChange:n('wrongChange'),unresolved:part.filter(r=>r.operation==='unresolved').length,
      calls:sum('calls'),read:sum('read'),medianMs:medianMs(part)}
  })))
  for (const arm of arms) {
    const part=results.filter(r=>r.arm===arm)
    console.log(arm,'repaired',part.filter(r=>r.expected==='revert' && r.pass).length,
      'verified keep',part.filter(r=>r.expected==='keep' && r.pass).length,
      'verified unresolved',part.filter(r=>r.expected==='unresolved' && r.pass).length,
      'failed',part.filter(r=>!r.pass).map(r=>r.id+'/'+r.operation+(r.reason?'/'+r.reason:'')).join(' '))
  }
}
