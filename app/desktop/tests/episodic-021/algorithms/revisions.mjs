import { recover } from '../../episodic-020/algorithms/recover.mjs'

// Each experiment stream owns a single selected relation. A version is never
// reused, even when rollback restores the previous value and source verbatim.
export function begin(current,previous,source) {
  const target=previous.line
  const after=current.find(e=>e.line===target)
  if (!after || after.basis!==source.line) throw new Error('Unbound source')
  return {current,target,version:1,history:[{before:previous,after,source}]}
}

export function prepare(stream,owner) {
  const {target,version,current,history}=stream
  return {target,version,input:{current,owner,source:history.at(-1)?.source??null}}
}

export function commit(stream,request,reply) {
  const reject=reason=>({stream,operation:'rejected',reason})
  if (stream.target!==request.target || stream.version!==request.version) return reject('stale')
  let proposal
  try {proposal=JSON.parse(reply)} catch {return reject('json')}
  if (proposal?.target!==stream.target) return reject('target')
  const {current,history,target,version}=stream
  const {operation,state,reason}=recover({...request.input,current},history.at(-1),reply)
  if (reason) return reject(reason)
  if (operation==='keep' || operation==='unresolved') return {stream,operation}
  const changes=history.slice()
  if (operation==='revert') changes.pop()
  else changes.push({
    before:current.find(e=>e.line===target),after:state.find(e=>e.line===target),
    source:request.input.owner,
  })
  return {stream:{current:state,target,version:version+1,history:changes},operation}
}
