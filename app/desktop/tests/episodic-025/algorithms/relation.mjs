import assert from 'node:assert/strict'

const directions={丢失:'找回',购买:'维修'}
const positive=n=>Number.isSafeInteger(n) && n>0
export function validate(doc,events) {
  const {event,status,revision,history}=doc
  assert.ok(positive(revision) && positive(event.line))
  assert.ok(['丢失','购买','找回','维修'].includes(event.action))
  assert.match(event.date,/^\d{4}-\d{2}-\d{2}$/)
  assert.ok(Array.isArray(history) && history.length<=2)
  for (const link of [{...event,status},...history]) {
    assert.ok(['active','disputed','unknown','withdrawn'].includes(link.status))
    assert.ok(positive(link.basis))
    if (['unknown','withdrawn'].includes(link.status)) {
      assert.equal(link.prior,0)
    } else {
      const origin=events.get(link.prior)
      assert.ok(origin && directions[origin.action]===event.action &&
        origin.topic===event.topic && origin.date<=event.date,'Missing or incompatible origin')
    }
  }
}

// Only host-resolved decisions enter this experiment. No automatic classification.
export function revise(doc,change) {
  const {event,history,status}=doc
  assert.ok(['找回','维修'].includes(event.action))
  if (change.op==='unavailable') return doc
  const previous={status,prior:event.prior,basis:event.basis}
  let next,older=[previous,...history].slice(0,2)
  switch (change.op) {
    case 'challenge':
      assert.equal(status,'active')
      next={status:'disputed',prior:event.prior,basis:change.basis}
      break
    case 'confirm':
      assert.ok(positive(change.prior))
      next={status:'active',prior:change.prior,basis:change.basis}
      break
    case 'withdraw':
      next={status:'withdrawn',prior:0,basis:change.basis}
      older=[]
      break
    case 'undo':
      assert.ok(status==='active' && history.length,'No reversible confirmation')
      next=history[0]
      older=history.slice(1)
      break
    default: throw new Error('Unsupported change')
  }
  return {...doc,revision:doc.revision+1,status:next.status,history:older,
    event:{...event,prior:next.prior,basis:next.basis,detail:''}}
}

export function removeReferences(doc,line) {
  const pos=doc.history.findIndex(link=>link.prior===line)
  if (doc.event.prior===line) return revise(doc,{op:'withdraw',basis:doc.event.line})
  if (pos<0) return doc
  return {...doc,revision:doc.revision+1,history:doc.history.slice(0,pos)}
}

export function visible({event,status}) {
  if (status==='active') return event
  return {...event,prior:0,detail:Object.hasOwn(directions,event.action)?event.detail:''}
}
