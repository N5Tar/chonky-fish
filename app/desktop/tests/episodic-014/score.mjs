import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { catalog, scenes } from './scenes.mjs'
import { createContext } from './algorithms/context.mjs'
import { jobs, arms, present, read, save, verify } from './run.mjs'

const engine = createContext(catalog)
const rows = new Map()
for (const job of jobs) {
  const row = read(job.id)
  verify(engine,job,row)
  rows.set(job.id,row.turns)
}
if (!present('order')) save('order',Object.fromEntries(scenes.map(({id})=>[id,randomInt(2)?arms:arms.slice().reverse()])))
const order = read('order')
const report = process.argv.includes('--report')
const marks = report?read('marks'):{}
const stats = {}, times = {full:[],compact:[]}
const dialogues = {full:0,compact:0}
let gain=0,loss=0
for (const {id,turns} of scenes) {
  const pair = order[id]
  assert.deepEqual(pair.slice().sort(),arms.slice().sort())
  const clean = {full:true,compact:true}
  if (report) assert.match(marks[id],/^[01]{6}$/,id)
  for (const [i,{message,group,target,goal}] of turns.entries()) {
    const row = arm=>rows.get(id+'-'+arm)[i]
    const label = id+'.'+(i+1)
    if (!report) {
      console.log(label,message,'|',goal)
      pair.forEach((arm,j)=>console.log('AB'[j],row(arm).reply.replace(/\s+/g,' ')))
      continue
    }
    const reply = arm=>Number(marks[id][2*i+pair.indexOf(arm)])
    gain+=Number(reply('compact')>reply('full'))
    loss+=Number(reply('compact')<reply('full'))
    for (const arm of arms) {
      const {calls,ms} = row(arm)
      clean[arm] &&= Boolean(reply(arm))
      const first = group==='chat' ? !calls.length : same(calls[0]?.found,target)
      const wrong = calls.some(c=>c.found!==null && !same(c.found,target))
      const replay = calls.map(c=>engine.handle({arm:'compact',message:turns.map(t=>t.message)},c.args,i).trace)
      const reduced = group==='chat' ? !calls.length : same(replay[0]?.found,target)
      if (group!=='chat') times[arm].push(ms)
      for (const key of new Set([group,group==='chat'?'chat':'memory','all'])) {
        const s = stats[key+'-'+arm] ??= {n:0,used:0,calls:0,repeat:0,first:0,reduced:0,wrong:0,wrongFail:0,reply:0,one:0}
        s.n++
        s.used+=Number(calls.length>0)
        s.calls+=calls.length
        s.repeat+=Number(calls.length>1)
        s.first+=Number(first)
        s.reduced+=Number(reduced)
        s.wrong+=Number(wrong)
        s.wrongFail+=Number(wrong && !reply(arm))
        s.reply+=reply(arm)
        s.one+=Number(first && reply(arm) && calls.length===(group==='chat'?0:1))
      }
      if (!first || wrong || !reply(arm) || calls.length>1 || reduced!==first) {
        console.log(label,arm,'first',first,'reply',reply(arm),'reduced',reduced,JSON.stringify(calls))
      }
    }
  }
  if (report) for (const arm of arms) dialogues[arm]+=Number(clean[arm])
}
engine.close()
if (report) {
  console.table(stats)
  console.log('all replies pass by dialogue',dialogues,'compact vs full replies', {gain,loss})
  for (const arm of arms) {
    const values = times[arm].sort((a,b)=>a-b)
    console.log(arm,'memory turns p50/p95 ms',...[.5,.95].map(p=>values[Math.ceil(values.length*p)-1]))
  }
}
