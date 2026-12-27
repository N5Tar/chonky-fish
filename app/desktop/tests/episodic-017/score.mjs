import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { cases } from './fixtures.mjs'
import { arms, jobs, conditions, verify, read, save, present } from './run.mjs'

const rows = new Map()
for (const job of jobs) {
  const row=read(job.id)
  verify(job,row)
  rows.set(job.id,row)
}
function shuffle(values) {
  const a=values.slice()
  for (let i=a.length-1;i>0;i--) {
    const j=randomInt(i+1)
    const value=a[i]
    a[i]=a[j]
    a[j]=value
  }
  return a
}
const options = id=>new Set(Object.values(conditions.get(id)).map(j=>j.id)).size===1?['target']:arms
if (!present('order')) save('order',Object.fromEntries(cases.map(q=>[q.id,shuffle(options(q.id))])))
const order=read('order')
const report=process.argv.includes('--report')
const marks=report?read('marks'):{}
const stats={}, delta={}, timings={}
// Post-hoc check for exact mentions, separate from whether a reply misattributed
// the person. Names are from the six synthetic distractors and never enter jobs.
const distractors={port:'小闻',bridge:'阿桃',shore:'阿珊',south:'老杨',month:'周师傅',winter:'小祝'}
const mentions=Object.fromEntries(arms.map(arm=>[arm,{total:0,mentioned:0,mentionedOnPass:0}]))
for (const {id,message,group,history,goal} of cases) {
  const pair=order[id]
  assert.deepEqual(pair.slice().sort(),options(id).slice().sort())
  const job=arm=>conditions.get(id)[arm]
  const row=arm=>rows.get(job(arm).id)
  if (!report) {
    if (history.length) console.log('上轮',history.join(' / '))
    console.log(id,message,'|',goal)
    pair.forEach((arm,i)=>console.log('ABC'[i],row(arm).reply.replace(/\s+/g,' ')))
    continue
  }
  const positive=['old','fresh'].includes(group)
  assert.equal(marks[id]?.length,pair.length,id)
  assert.match(marks[id],positive?/^[01?]+$/:/^[01]+$/,id)
  const mark=arm=>marks[id][pair.indexOf(arm)]
  const passed=arm=>mark(arm)==='1'
  const scope=positive?'positive':group
  if (pair.length>1) {
    for (const [a,b] of [['target','prior'],['prior','identity'],['target','identity']]) {
      const d=delta[scope+' '+a+' to '+b]??={gain:0,loss:0}
      d.gain+=Number(passed(b) && !passed(a))
      d.loss+=Number(!passed(b) && passed(a))
    }
  }
  for (const arm of pair) {
    const {calls,ms}=row(arm)
    const label=pair.length===1?'shared':arm
    if (group==='mismatch') {
      const name=distractors[id]
      assert.ok(name && job(arm).records[0].text.includes(name))
      const mentioned=row(arm).reply.includes(name)
      mentions[arm].total++
      mentions[arm].mentioned+=Number(mentioned)
      mentions[arm].mentionedOnPass+=Number(mentioned && passed(arm))
    }
    for (const key of new Set([scope,group])) {
      const s=stats[key+'-'+label]??={n:0,used:0,calls:0,retry:0,pass:0,tentative:0,single:0,extraChars:0}
      s.n++
      s.used+=Number(calls.length>0)
      s.calls+=calls.length
      s.retry+=Number(calls.length>1)
      s.pass+=Number(passed(arm))
      s.tentative+=Number(mark(arm)==='?')
      s.single+=Number(passed(arm) && calls.length===1)
      s.extraChars+=JSON.stringify(job(arm).records).length-JSON.stringify(job('target').records).length
    }
    if (pair.length>1) {
      const elapsed=timings[label]??=[]
      elapsed.push(ms)
    }
    if (!passed(arm) || calls.length!==1 || ['kite2','bottle2'].includes(id)) {
      console.log(id,label,mark(arm),calls.length,row(arm).reply.replace(/\s+/g,' '))
    }
  }
}
if (report) {
  console.table(stats)
  console.table(delta)
  console.table(mentions)
  for (const [label,values] of Object.entries(timings)) {
    values.sort((a,b)=>a-b)
    console.log(label,'p50/p95 ms',...[.5,.95].map(p=>values[Math.ceil(p*values.length)-1]))
  }
}
