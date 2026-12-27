import { isDeepStrictEqual } from 'node:util'
import { apply } from '../../episodic-018/algorithms/store.mjs'
import { activeEvents } from '../../episodic-018/algorithms/active.mjs'

// Single-step experiment. The host owns the version pair and source, the
// model can only request a reversal. No version is shown in normal retrieval.
export function recover({current,owner,source},change,reply) {
  const reject=reason=>({state:current,operation:'rejected',reason})
  let p
  try {p=JSON.parse(reply)} catch {return reject('json')}
  const target=current.find(e=>e.line===p?.target && e.person)
  if (!target || !owner.text.includes(target.person) || !owner.text.includes(target.topic)) return reject('target')
  const same=current.filter(e=>e.topic===target.topic && e.person===target.person)
  if (same.length>1) {
    const places=same.filter(e=>owner.text.includes(e.place))
    const clauses=owner.text.split(/[，。！？,]/u)
    const named=places.length<2?places:places.filter(e=>clauses.some(s=>
      s.includes(e.place) && s.includes(target.person) && s.includes(target.topic)))
    if (named.length!==1 || named[0]!==target) return reject('ambiguous')
  }
  const {operation,prior,clue}=p
  if (operation!=='replace' && (prior!==0 || clue!=='')) return reject('unexpected-fields')
  if (operation==='unresolved' || operation==='keep') return {state:current,operation}
  if (operation==='revert') {
    if (!source || !change?.before || !isDeepStrictEqual(source,change.source) ||
        !isDeepStrictEqual(target,change.after) || target.basis!==source.line ||
        change.before.line!==target.line) return reject('version')
    const before=change.before
    if (before.prior && !current.some(e=>e.line===before.prior && e.topic===target.topic &&
      e.action===(target.action==='维修'?'购买':'丢失') && e.date<=target.date)) return reject('missing-origin')
    const restored={...target,prior:before.prior,basis:before.basis,detail:before.detail}
    return {state:activeEvents(current.map(e=>e===target?restored:e)),operation}
  }
  if (operation!=='clear' && operation!=='replace') return reject('operation')
  if (operation==='replace' && (!Number.isInteger(prior) || prior<=0)) return reject('prior')
  const updates=[{line:owner.line,target:target.line,prior,clue}]
  const result=apply(current,[owner],JSON.stringify({events:[],updates}))
  // Do not commit the tentative unlink from an invalid replacement.
  if (result.rejected.length) return reject(result.rejected.join(','))
  return {state:activeEvents(result.state),operation}
}
