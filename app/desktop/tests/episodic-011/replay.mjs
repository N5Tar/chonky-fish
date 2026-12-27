// Post-hoc diagnostic. Replay recorded first-choice topics as search terms, never as answers.
import { stories } from './scenes.mjs'
import { read, jobs, verify } from './run.mjs'
import { createExperiment, materialize } from './index.mjs'

const notes = materialize(stories,read('tags'))
const engine = createExperiment(notes)
const topics = new Map(notes.map(n => [n.id,n.topic]))
const replay = (job,query,i) => {
  const { trace } = engine.handle(job,{query},i)
  if (trace.reason !== 'topic' || !trace.top.length) return trace
  const topic = topics.get(trace.top[0])
  return engine.handle(job,{query:query+' '+topic},i).trace
}
try {
  for (const job of jobs(notes).filter(j=>j.arm==='tri')) {
    const row = read(job.id)
    verify(job,row,engine)
    for (const [i,t] of row.turns.entries()) {
      const changed = []
      for (const c of t.calls) {
        const alt = replay(job,c.query,i)
        if (JSON.stringify(alt.result)!==JSON.stringify(c.result)) changed.push(alt.result)
      }
      if(changed.length) console.log(job.id,i+1,JSON.stringify(changed))
    }
  }
  // Same location and requested attribute, but unrelated items not in the corpus.
  for (const text of ['柳街买的那张书桌花了多少钱？','周六画室教我素描的是哪位？','云岭那回谁借我登山杖？']) {
    const job={message:[text],arm:'tri'}
    console.log(text,engine.handle(job,{query:text},0).trace.result,'->',replay(job,text,0).result)
  }
} finally { engine.close() }
