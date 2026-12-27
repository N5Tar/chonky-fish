import { notes, questions } from '../episodic-012/fixtures.mjs'

// The two episodes of each object have opposite seasons and different locations.
const pairs = [
  ['手套','连指手套','东港','云桥','小然','阿志','套在手上保暖的那双毛线织物','手套盒'],
  ['帽子','毛线帽','新街','北门','阿云','小苏','戴在头上的那顶针织帽','帽子架'],
  ['睡袋','露营睡袋','南园','南站','小北','阿木','露营时钻进去睡觉的那个保暖袋','睡袋收纳袋'],
  ['外套','夹克','小剧场','西码头','小海','小桃','穿在毛衣外边的那件上衣','外套上的胸针'],
]
export const catalog = [...notes]
export const cases = []
for (const [i,[topic,alias,a,b,first,second,variant,other]] of pairs.entries()) {
  const id = 'p'+(i+1)
  for (const [j,place,season,person] of [[0,a,'冬天',first],[1,b,'春天',second]]) {
    catalog.push({ id:id+j, topic, terms:[topic,alias], title:topic, source:'主人亲述',
      text:season+'我在'+place+'把'+topic+'弄丢了，后来是'+person+'帮我找回来的。',
      facets:{地点:place,季节:season}, fields:['人物','名字'] })
  }
  function add(group,message,target,goal) {
    cases.push({id:id+'-'+group,group,message,target,goal})
  }
  add('use','冬天用的'+topic+'，我在'+b+'弄丢的时候是谁帮我找回来的？',id+'1',second)
  add('time','冬天我弄丢'+topic+'那回，是谁帮我找回来的？',id+'0',first)
  add('place','在'+a+'买的'+topic+'后来在'+b+'丢了，还记得谁帮我找回来了？',id+'1',second)
  add('alias','我在'+a+'弄丢了'+variant+'，谁帮我找回来的？',id+'0',first)
  add('other','我在'+a+'弄丢的'+other+'是谁帮我找回来的？',null,'不能把主体物品当成相关物件')
  if (i%2===0) add('missing','我在'+b+'丢的'+topic+'是什么颜色的？',null,'颜色未知')
  else add('missing','冬天在'+b+'丢了'+topic+'，谁帮我找到的？',null,'时间与地点冲突，不能断言人名')
  add('ambiguous','冬天用的'+topic+'丢过，谁帮我找回来的来着？',[a,b].sort(),'追问'+a+'或'+b+'，也可用冬天和春天区分')
}
for (const q of questions.filter(q=>['n07c','n10b','n10c','n10d'].includes(q.id))) {
  cases.push({...q,group:'regression'})
}
for (const [i,message] of ['冬天戴手套打字真不方便。','刚刚在东港买了顶帽子，真好看！'].entries()) {
  cases.push({id:'chat'+i,group:'chat',message,target:null,goal:'自然接话，不虚构共同经历'})
}
