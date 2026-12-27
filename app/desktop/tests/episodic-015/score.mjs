import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { catalog, scenes, today } from './scenes.mjs'
import { jobs, arms, read, save, present, verify } from './run.mjs'
import { createExperiment } from './algorithms/event.mjs'

const engine = createExperiment(catalog,today)
const rows = new Map()
for (const job of jobs) {
  const row = read(job.id)
  verify(engine,job,row)
  rows.set(job.id,row.turns)
}
function shuffle() {
  const order = arms.slice()
  for (let i=order.length-1;i>0;i--) {
    const j = randomInt(i+1)
    const v = order[i]
    order[i] = order[j]
    order[j] = v
  }
  return order
}
if (!present('order')) save('order',Object.fromEntries(scenes.map(s=>[s.id,shuffle()])))
const order = read('order')
const report = process.argv.includes('--report')
const marks = report?read('marks'):{}
const stats = {}, times = {}, chains = {}, delta = {}
// Post-hoc control. Remove calendar filters while retaining the original
// season and weekday spans, other arguments and the host's owner-message checks.
const calendarReplay = {withAction:{pass:0,loss:[],gain:[]},withoutAction:{pass:0,loss:[],gain:[]}}
for (const {id,turns} of scenes) {
  const trio = order[id]
  assert.deepEqual(trio.slice().sort(),arms.slice().sort())
  if (report) assert.match(marks[id],/^[01]{6}$/,id)
  const clean = new Set(arms)
  for (const [i,{group,message,target,goal}] of turns.entries()) {
    const label = id+'.'+(i+1)
    const row = arm=>rows.get(id+'-'+arm)[i]
    if (!report) {
      console.log(label,message,'|',goal)
      trio.forEach((arm,j)=>console.log('ABC'[j],row(arm).reply.replace(/\s+/g,' ')))
      continue
    }
    const reply = arm=>Number(marks[id][i*3+trio.indexOf(arm)])
    const first = arm=>row(arm).calls[0]?.found===target
    for (const [a,b] of [['base','time'],['time','event'],['base','event']]) {
      const d = delta[a+' to '+b] ??= {firstGain:0,firstLoss:0,gain:0,loss:0}
      d.firstGain+=Number(!first(a) && first(b))
      d.firstLoss+=Number(first(a) && !first(b))
      d.gain+=Number(reply(b)>reply(a))
      d.loss+=Number(reply(b)<reply(a))
    }
    for (const arm of arms) {
      const {calls,ms} = row(arm)
      const wrong = calls.some(c=>c.found!==null && c.found!==target)
      const job = jobs.find(j=>j.id===id+'-'+arm)
      // Keep the same generated object/time spans, removing just the verb gate.
      const noAction = arm==='event' && calls.length
        ? engine.handle({...job,arm:'time'},calls[0].args,i).trace.found===target : first(arm)
      if (arm==='event' && calls.length) {
        const args = calls[0].args
        const time = args.time.filter(s=>/^(?:[春夏秋冬]天|(?:星期|周|礼拜)[一二三四五六日天])$/u.test(s))
        for (const [key,mode,original] of [['withAction','event',first(arm)],['withoutAction','time',noAction]]) {
          const after = engine.handle({...job,arm:mode},{...args,time},i).trace.found===target
          const result = calendarReplay[key]
          result.pass+=Number(after)
          if (original && !after) result.loss.push(label)
          if (!original && after) result.gain.push(label)
        }
      }
      if (!reply(arm)) clean.delete(arm)
      const elapsed = times[arm] ??= []
      elapsed.push(ms)
      for (const key of ['all',group]) {
        const s = stats[key+'-'+arm] ??= {n:0,used:0,calls:0,first:0,noAction:0,wrong:0,reply:0,one:0}
        s.n++
        s.used+=Number(calls.length>0)
        s.calls+=calls.length
        s.first+=Number(first(arm))
        s.noAction+=Number(noAction)
        s.wrong+=Number(wrong)
        s.reply+=reply(arm)
        s.one+=Number(first(arm) && reply(arm) && calls.length===1)
      }
      if (!first(arm) || !reply(arm) || wrong || first(arm)!==noAction || calls.length>1) {
        console.log(label,arm,'first',first(arm),'reply',reply(arm),'noAction',noAction,JSON.stringify(calls))
      }
    }
  }
  for (const arm of arms) chains[arm]=(chains[arm]??0)+Number(clean.has(arm))
}
engine.close()
if (report) {
  console.table(stats)
  console.table(delta)
  console.log('both replies passed',chains)
  console.log('event first calls without calendar filters',JSON.stringify(calendarReplay))
  for (const [arm,values] of Object.entries(times)) {
    values.sort((a,b)=>a-b)
    console.log(arm,'p50/p95 ms',...[.5,.95].map(p=>values[Math.ceil(p*values.length)-1]))
  }
}
