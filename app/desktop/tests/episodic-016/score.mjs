import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { scenes } from './scenes.mjs'
import { data, jobs, arms, read, save, present, verify } from './run.mjs'
import { createRelations } from './algorithms/relations.mjs'

const engine = createRelations(data)
const rows = new Map()
for (const job of jobs) {
  const row = read(job.id)
  verify(engine,job,row)
  rows.set(job.id,row.turns)
}
if (!present('order')) save('order',Object.fromEntries(scenes.map(s=>[s.id,randomInt(2)?arms:arms.slice().reverse()])))
const order = read('order')
const report = process.argv.includes('--report')
const marks = report?read('marks'):{}
const stats = {}, times = {flat:[],linked:[]}, chains = {flat:0,linked:0}
const delta = {firstGain:0,firstLoss:0,replyGain:0,replyLoss:0}
for (const {id,turns} of scenes) {
  const pair = order[id]
  assert.deepEqual(pair.slice().sort(),arms.slice().sort())
  if (report) assert.match(marks[id],/^[01]{4}$/,id)
  const clean = new Set(arms)
  for (const [i,{group,message,target,goal}] of turns.entries()) {
    const label = id+'.'+(i+1)
    const row = arm=>rows.get(id+'-'+arm)[i]
    if (!report) {
      console.log(label,message,'|',goal)
      pair.forEach((arm,j)=>console.log('AB'[j],row(arm).reply.replace(/\s+/g,' ')))
      continue
    }
    const reply = arm=>Number(marks[id][2*i+pair.indexOf(arm)])
    const first = arm=>same(row(arm).calls[0]?.found,target)
    delta.firstGain+=Number(first('linked') && !first('flat'))
    delta.firstLoss+=Number(first('flat') && !first('linked'))
    delta.replyGain+=Number(reply('linked')>reply('flat'))
    delta.replyLoss+=Number(reply('linked')<reply('flat'))
    for (const arm of arms) {
      const {calls,ms} = row(arm)
      const wrong = calls.some(c=>c.found!==null && !same(c.found,target))
      const other = jobs.find(j=>j.id===id+'-'+arms.find(x=>x!==arm))
      const replay = calls.length?engine.handle(other,calls[0].args,i).trace:undefined
      if (!reply(arm)) clean.delete(arm)
      times[arm].push(ms)
      for (const key of ['all',group]) {
        const s = stats[key+'-'+arm] ??= {n:0,used:0,calls:0,first:0,otherHost:0,wrong:0,reply:0,one:0}
        s.n++
        s.used+=Number(calls.length>0)
        s.calls+=calls.length
        s.first+=Number(first(arm))
        s.otherHost+=Number(same(replay?.found,target))
        s.wrong+=Number(wrong)
        s.reply+=reply(arm)
        s.one+=Number(first(arm) && reply(arm) && calls.length===1)
      }
      if (!first(arm) || !reply(arm) || wrong || calls.length>1) {
        console.log(label,arm,'first',first(arm),'reply',reply(arm),'other',JSON.stringify(replay?.found),JSON.stringify(calls))
      }
    }
  }
  for (const arm of clean) chains[arm]++
}
engine.close()
if (report) {
  console.table(stats)
  console.log('paired changes',delta,'both replies passed',chains)
  for (const [arm,values] of Object.entries(times)) {
    values.sort((a,b)=>a-b)
    console.log(arm,'p50/p95 ms',...[.50,.95].map(p=>values[Math.ceil(p*values.length)-1]))
  }
}
