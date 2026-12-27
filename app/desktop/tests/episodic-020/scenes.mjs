import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { messages } from '../episodic-019/scenes.mjs'
import { apply } from '../episodic-018/algorithms/store.mjs'
import { activeEvents } from '../episodic-018/algorithms/active.mjs'

// Frozen synthetic state from the four 019 revised batches, before interference.
export const groups=JSON.parse(readFileSync(new URL('before-noise.json',import.meta.url),'utf8'))
const inputs=[
  [141,121,111,'南园',
    '之前的标记看错了。今天我亲自核实，小雨在前台找回的雨伞就是南园丢的那把。',
    '小雨帮我找回雨伞这事，你核对一下上次我是怎么说的，别凭印象。',
    '小雨找回的雨伞我没法确定是哪把，先别认作南园那把。',
    '小雨找回的雨伞你弄反了，伞柄名字对上了，确实是北门丢的。',112],
  [142,122,114,'枫桥',
    '今天在枫桥喝咖啡时我看了杯底刻字，阿蓝找回的保温杯确实是枫桥丢的那个。',
    '阿蓝找回的保温杯，你翻翻我上次的原话，看看记串了没。',
    '阿蓝找回的保温杯，丢在哪儿我说不准了，先撤掉那个地点。',
    '我问过阿蓝了，找回的保温杯是海湾丢的那个，之前记错啦。',113],
  [241,222,212,'柳巷',
    '朋友说的我查过了，工单编号一致，老何在西馆修好的吉他是柳巷那把。',
    '老何在西馆修的那把吉他，按我上次的原话核对一下，东馆那把不用动。',
    '老何在西馆修的吉他不能确定是柳巷买的，东馆那把没变。',
    '翻到西馆的收据了，老何在那里修的吉他我现在能确认就是柳巷那把。',212],
  [341,321,311,'青岭',
    '旧便签只是个线索，不过我对了发票，小兰修好的台灯确实是青岭买的。',
    '小兰修好的台灯，你查查最后那次我到底怎么说的，有记错的就纠正。',
    '小兰确实修好了台灯，我并不知道是从哪里买的，别再说青岭了。',
    '认错了，小兰修的台灯实际在溪口买的，我刚看了序列号。',312],
  [342,322,314,'桃林',
    '虽然我做了个梦，但醒来后我核对了照片，小青找回的水壶真是桃林丢的。',
    '小青帮我找回的水壶，照我上次自己说的检查一下记录吧。',
    '小青找回水壶是真的，具体是哪只我还没确认，丢失地点别写死。',
    '小青帮我找回的水壶不是桃林那只，确认是兰亭丢的。',313],
  [441,421,411,'竹园',
    '本来不敢确定，后来从照片上认出了贴纸，阿黎找回的笔袋是竹园丢的。',
    '关于阿黎找回的笔袋，帮我核对一下你记的跟我那天说的一不一样。',
    '我没说阿黎找回的笔袋就是竹园的，具体哪只还不知道。',
    '阿黎给我看过实物了，找回的笔袋是松湖丢的那只，改一下。',412],
  [442,422,413,'云街',
    '老顾去云街买菜时我顺便对了保修单，他修的电扇就是云街买的那台。',
    '老顾修的电扇，回头看下我上一次的原话，核对购买地有没有搞错。',
    '老顾修了电扇，但我不能肯定从哪儿买的，撤掉购买地这个关联。',
    '老顾维修的电扇是石桥买的那台，云街只是他买菜的地方。',414],
]

export const cases=inputs.map(([line,target,prior,clue,confirmed,check,clear,correct,replacement])=>{
  const index=messages.findIndex(s=>s[3].some(m=>m.line===line))
  const source=messages[index][3].find(m=>m.line===line)
  const previous=groups[index].find(e=>e.line===target)
  const build=m=>{
    const r=apply(groups[index],[m],JSON.stringify({events:[],updates:[{line,target,prior,clue}]}))
    assert.deepEqual(r.rejected,[])
    return activeEvents(r.state)
  }
  const current=build(source)
  const trusted={...source,text:confirmed}
  assert.deepEqual(current,build(trusted))
  return {index,target,current,previous,source,trusted,check,clear,correct,replacement}
})

// One blind input represents both possible histories. Neither branch label nor
// the version to restore is sent to the model.
export const modes=['blind','audit','control','clear','correct']
export const jobs=modes.flatMap((mode,j)=>cases.map((c,i)=>{
  const owner={line:501+i,date:'2026-04-09',text:mode==='clear'?c.clear:mode==='correct'?c.correct:c.check}
  const source=mode==='audit'?c.source:mode==='control'?c.trusted:null
  const change={before:c.previous,after:c.current.find(e=>e.line===c.target),source:source??c.source}
  return {id:'case-'+i+'-'+j,mode,c,change,input:{current:c.current,owner,source}}
}))
