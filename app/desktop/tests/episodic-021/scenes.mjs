import { cases } from '../episodic-020/scenes.mjs'
import { begin,prepare,commit } from './algorithms/revisions.mjs'

export const stages=['pending','confirm','verify','withdraw','verifyWithdrawal','renew','verifyRenewal']
const review=[
  '小雨帮我找回的雨伞，你现在的记录和我最近那次说的一致吗？',
  '你再看一眼，阿蓝找回的保温杯跟我最后说的能对上吗？',
  '老何在西馆修的吉他，核对一下我最后那次说法。',
  '小兰修的台灯，我最近一次是怎么讲的？检查一下有没有记错。',
  '帮我复核小青找回的水壶，按我最近说的核对。',
  '阿黎找回的笔袋，你对一下我上一次的原话。',
  '老顾修的电扇，麻烦检查一下最新那条记录有没有误解我的意思。',
]
export const series=cases.map((c,i)=>({
  c,initial:begin(c.current,c.previous,c.source),
  owners:[c.check,c.trusted.text,review[i],c.clear,c.check,c.correct,review[i]].map((text,j)=>({
    line:600+i*10+j,date:'2026-04-'+(10+j),text,
  })),
}))

// The first decision is evaluated on a fork, then delivered late on the
// main branch. Two later deliveries replay outdated writes, not new requests.
export async function play(scenario,ask) {
  let stream=scenario.initial
  const steps=[]
  const late=new Map([[1,0],[3,1],[5,3]])
  for (const [j,owner] of scenario.owners.entries()) {
    const request=prepare(stream,owner)
    const reply=await ask(j,request)
    if (reply===undefined) break
    const result=commit(stream,request,reply)
    if (j!==0) stream=result.stream
    let delayed
    if (late.has(j)) {
      const prior=steps[late.get(j)]
      delayed=commit(stream,prior.request,prior.reply)
      stream=delayed.stream
    }
    steps.push({request,reply,result,delayed,stream})
  }
  return steps
}
