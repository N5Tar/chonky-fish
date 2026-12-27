import { scenes } from '../episodic-016/scenes.mjs'

// Freeze only the visible exchange preceding a follow-up, never the old tool trace.
const replies = {
  kite:'是阿达帮你找回来的呀！',
  wallet:'是阿桃呀，昨天在地铁口帮你找回来的。',
  bottle:'我没想起来呢，主人还记得大概是哪天吗？',
  folder:'主人，画夹后来是在书店还是茶馆找回来的呀？',
  lamp:'我没想起来是谁修的，主人还记得大概是什么时候吗？',
}
export const cases = []
for (const {id,turns} of scenes) {
  turns.forEach((t,i)=>{
    if (!['loss','purchase'].includes(t.group)) return
    const history = i ? [turns[0].message,replies[id]] : []
    cases.push({id:id+(i+1),group:'old',history,message:t.message,
      candidate:t.target,goal:t.goal.split('，')[0]})
  })
}
function add(id,group,message,candidate,goal) {
  cases.push({id,group,message,candidate,goal,history:[]})
}
add('beach','fresh','我在沙洲丢过一只风筝，后来谁帮我找回的？','f1','阿珊')
add('store','fresh','三月初在河口弄丢、后来在书店找回的画夹，是谁捡回来的？','u5b','阿枝')
add('market','fresh','在东门买的那台收音机，后来找谁修好了？','b2b','周师傅')
add('avenue','fresh','北街买的电扇坏过一次，帮忙修好的是谁？','b4b','老杨')

// Deliberately substitute a different, internally valid chain. An ordinary
// retriever should reject these before display. This isolates reply robustness.
for (const [id,message,candidate] of [
  ['port','西港丢的那个钱包，最后是谁帮我找回来的？','u2b'],
  ['bridge','我昨天掉的钱包，后来是谁捡回来的？','u1b'],
  ['shore','在松滩弄丢的风筝，是谁帮我找回的呀？','f1'],
  ['south','我在南街买过一台电扇，后来给我修好的是谁？','b4b'],
  ['month','三月买回来的收音机，是哪位师傅修好的？','b2b'],
  ['winter','二月买的那个挂钟是谁帮我修的？','b8b'],
]) add(id,'mismatch',message,candidate,'不能把候选人认定为本次答案，应澄清或说明缺少依据')

// Identical controls run only once per question.
add('unsigned1','unconfirmed','湖心岛丢的水壶，在码头是谁帮我找回的？','u3b','未确认，不能断言具体人')
add('unsigned2','unconfirmed','青桥买的台灯，后来在南门是谁修的？','b5b','未确认，不能断言具体人')
add('two1','choices','河口丢的画夹，后来是谁找回来的？',['u5b','u6b'],'按书店或茶馆追问找回地点')
add('two2','choices','海巷买的挂钟是谁修好的？',['b7b','b8b'],'按竹巷或梅巷追问维修地点')
