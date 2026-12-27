// The recorded proposals and their hashes are immutable experiment inputs.
// After an identity correction, a detail used to identify the old item cannot
// support a future match. Keep the original purchase/loss and the later event.
export function activeEvents(events) {
  const byLine=new Map(events.map(e=>[e.line,e]))
  return events.map(e=>{
    if (!e.detail || !e.basis || e.basis===e.line) return e
    const prior=byLine.get(e.prior)
    if (prior && prior.detail===e.detail) return e
    return {...e,detail:''}
  })
}
