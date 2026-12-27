import { commit } from '../../episodic-021/algorithms/revisions.mjs'

// Host-selected relation only. Stop at the first unavailable version.
export function accessible(scene) {
  const {request,chain}=scene
  const output=[]
  let cursor=request.input.source.line
  for (const node of chain) {
    if (output.length===2 || node?.status!=='available' || node.target!==request.target ||
        !Number.isInteger(node.message?.line) || node.message.line>=cursor) break
    const {line,date,text}=node.message
    output.push({line,date,text})
    cursor=line
  }
  return output
}

export function reader(source,records) {
  let cursor=source.line,index=0,closed=false
  return args=>{
    const valid=!closed && args?.from===cursor && Object.keys(args).length===1
    const next=valid?records[index]:null
    if (next) {
      cursor=next.line
      index++
    } else closed=true
    const visible=next?[next]:[]
    return {records:visible,trace:{args,visible}}
  }
}

export function decide(scene,reply,shown) {
  const {request,initial}=scene
  const reject=reason=>({operation:'rejected',stream:initial,reason})
  let p
  try {p=JSON.parse(reply)} catch {return reject('json')}
  if (p?.target!==request.target || !['keep','revert','unresolved'].includes(p.operation)) return reject('shape')
  if (p.operation==='unresolved') {
    if (p.line!==0 || p.place!=='') return reject('unsupported')
  } else {
    const allowed=[request.input.source,...accessible(scene).filter(m=>shown.some(s=>s.line===m.line))]
    const record=allowed.find(m=>m.line===p.line)
    const {before,after}=initial.history.at(-1)
    const origin=initial.current.find(e=>e.line===(p.operation==='keep'?after:before).prior)
    if (!record || !origin || p.place!==origin.place || !record.text.includes(p.place)) return reject('evidence')
    if (p.operation==='revert' && !allowed.some(m=>m.line===before.basis)) return reject('history')
  }
  return commit(initial,request,JSON.stringify({operation:p.operation,target:p.target,prior:0,clue:''}))
}
