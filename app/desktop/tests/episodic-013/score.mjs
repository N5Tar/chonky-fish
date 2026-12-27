import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { catalog, cases } from './fixtures.mjs'
import { createEngine } from './algorithms/query.mjs'
import { jobs, arms, present, read, save, verify } from './run.mjs'

const engine = createEngine(catalog)
const rows = new Map()
for (const job of jobs) {
  const row = read(job.id)
  verify(engine,job,row)
  rows.set(job.id,row)
}
if (!present('order')) {
  save('order',Object.fromEntries(cases.map(q=>[q.id,randomInt(2)?arms.slice().reverse():arms])))
}
const order = read('order')
const report = process.argv.includes('--report')
const marks = report ? read('marks') : {}
const stats = {}, timing = {}, pairs = {}
// Post-hoc first-call replays only. Does not change what the agent saw or the blind marks.
const noEvent = {place:'',season:'',weekday:''}
const variants = {
  noModifiers:{modifiers:[]},
  noEvent,
  noField:{field:'其他'},
  compact:{...noEvent,field:'其他'},
  subjectAndTerms:{...noEvent,field:'其他',modifiers:[]},
  noTerms:{terms:[]},
}
const replayResults = Object.fromEntries(Object.keys(variants).map(k=>[k,{passed:0,misses:[]}]))
for (const q of cases) {
  const {id,message,goal,group,target} = q
  const pair = order[id]
  assert.deepEqual(pair.slice().sort(),arms.slice().sort())
  const row = arm=>rows.get(id+'-'+arm)
  if (!report) {
    console.log(id,message,'|',goal)
    pair.forEach((arm,i)=>console.log('AB'[i],row(arm).reply.replace(/\s+/g,' ')))
    continue
  }
  assert.match(marks[id],/^[01]{2}$/,id)
  const scope = ['regression','chat'].includes(group)?group:'new'
  const answer = arm=>Number(marks[id][pair.indexOf(arm)])
  const passes = calls=>group==='chat' ? !calls.length : same(calls[0]?.found,target)
  if (scope==='new') {
    const call = row('roles').calls[0]
    for (const [name,changes] of Object.entries(variants)) {
      const result = replayResults[name]
      if (call && passes([engine.handle({arm:'roles',message},{...call.args,...changes}).trace])) result.passed++
      else result.misses.push(id)
    }
  }
  const delta = answer('roles')-answer('words')
  const change = Number(passes(row('roles').calls))-Number(passes(row('words').calls))
  const p = pairs[scope] ??= {firstGain:0,firstLoss:0,answerGain:0,answerLoss:0}
  p.firstGain+=Number(change>0)
  p.firstLoss+=Number(change<0)
  p.answerGain+=Number(delta>0)
  p.answerLoss+=Number(delta<0)
  for (const arm of arms) {
    const {calls,ms} = row(arm)
    const first = passes(calls)
    const wrong = calls.some(c=>c.found!==null && !same(c.found,target))
    const replay = calls.map(c=>engine.handle({arm:'words',message},c.args).trace)
    for (const key of new Set([scope,group])) {
      const s = stats[key+'-'+arm] ??= {n:0,used:0,calls:0,repeat:0,first:0,wordsReplay:0,wrong:0,reply:0,one:0}
      s.n++
      s.used+=Number(calls.length>0)
      s.calls+=calls.length
      s.repeat+=Number(calls.length>1)
      s.first+=Number(first)
      s.wordsReplay+=Number(passes(replay))
      s.wrong+=Number(wrong)
      s.reply+=answer(arm)
      s.one+=Number(first && answer(arm) && calls.length===(group==='chat'?0:1))
    }
    ;(timing[scope+'-'+arm]??=[]).push(ms)
    if (!first || !answer(arm) || wrong || calls.length>1) {
      console.log(id,arm,'first',first,'reply',answer(arm),JSON.stringify(calls))
    }
  }
}
engine.close()
if (report) {
  console.table(stats)
  console.table(pairs)
  console.log('post-hoc roles replays, new questions',replayResults)
  for (const [name,values] of Object.entries(timing)) {
    values.sort((a,b)=>a-b)
    console.log(name,'p50/p95 ms',...[.50,.95].map(p=>values[Math.ceil(values.length*p)-1]))
  }
}
