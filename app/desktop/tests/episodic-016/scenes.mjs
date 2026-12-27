import { catalog as previous, today } from '../episodic-015/scenes.mjs'
export { today }

// Facts and relations are synthetic. All records are shared by both arms.
export const catalog = previous.map(n=>({...n}))
export const links = []
function note(id,topic,place,action,text,entity,date) {
  catalog.push({id,topic,title:topic,terms:[topic],source:'主人亲述',facets:{地点:place},
    fields:entity && ['丢失','购买'].includes(action)?[]:['人物','名字'],action,text,entity,date})
}

// A part can stand for the whole only for a particular operation with supporting evidence.
export const parts = [
  {part:'吉他弦',whole:'吉他',action:'调音',evidence:['s30','s31']},
  {part:'小提琴弦',whole:'小提琴',action:'调音',evidence:['r1']},
  {part:'相机镜头',whole:'相机',action:'清洗',evidence:['r2']},
  {part:'山地车刹车',whole:'单车',action:'维修',evidence:['r3']},
]
note('r1','小提琴','西桥','调音','西桥的田老师给我的小提琴调了弦。')
note('r2','相机','雨巷','清洗','在雨巷，阿景给我的相机清洗了镜头。')
note('r3','单车','石园','维修','在石园，阿勇修好了我那辆山地车的刹车。')
note('r4','单车','北坡','维修','在北坡，小齐帮我修了山地车。')
note('r5','相机','雨巷','维修','在雨巷帮我修好相机快门的是小丹。')
for (const n of catalog.filter(n=>n.id==='r3'||n.id==='r4')) n.terms.push('山地车')

function pair(id,topic,action,from,start,to,end,person,confirmed=true) {
  const lost = action==='丢失'
  const targetAction = lost?'找回':'维修'
  const entity = 'item-'+id
  note(id+'a',topic,from,action,start+'我在'+from+(lost?'丢了':'买了')+topic+'。',entity,start)
  note(id+'b',topic,to,targetAction,end+'在'+to+'，'+person+(lost?'帮我找回了':'帮我修好了')+topic+'。',entity,end)
  links.push({from:id+'a',to:id+'b',confirmed})
}
// Two kites from 015. The loss and recovery have different dates, the first
// loss is in March while its recovery was in April.
for (const [i,start,where] of [[0,'2026-03-30','松滩'],[1,'2026-02-28','沙洲']]) {
  const entity = 'kite-'+i
  const to = 'f'+i
  catalog.find(r=>r.id===to).entity=entity
  note('k'+i,'风筝',where,'丢失',start+'我在'+where+'丢了风筝。',entity,start)
  links.push({from:'k'+i,to,confirmed:true})
}
pair('u1','钱包','丢失','西港','2026-04-07','地铁口','2026-04-08','阿桃')
pair('u2','钱包','丢失','东桥','2026-04-08','便利店','2026-04-09','小闻')
pair('u3','水壶','丢失','湖心岛','2026-04-07','码头','2026-04-08','阿南',false)
pair('u4','水壶','丢失','林场','2026-03-02','码头','2026-03-09','小安')
pair('u5','画夹','丢失','河口','2026-03-01','书店','2026-03-03','阿枝')
pair('u6','画夹','丢失','河口','2026-03-09','茶馆','2026-03-12','小贝')
pair('b1','收音机','购买','花街','2026-03-06','东门','2026-04-08','胡师傅')
pair('b2','收音机','购买','东门','2026-02-08','花街','2026-03-09','周师傅')
pair('b3','电扇','购买','南街','2026-03-08','木巷','2026-04-08','小苏')
pair('b4','电扇','购买','北街','2026-02-08','木巷','2026-03-10','老杨')
pair('b5','台灯','购买','青桥','2026-03-01','南门','2026-04-08','阿明',false)
pair('b6','台灯','购买','白桥','2026-02-03','北门','2026-03-11','小季')
pair('b7','挂钟','购买','海巷','2026-02-01','竹巷','2026-03-10','阿乐')
pair('b8','挂钟','购买','海巷','2026-03-08','梅巷','2026-04-08','小祝')

export const scenes = []
function scene(id,...rows) {
  scenes.push({id,turns:rows.map(([group,message,target,goal])=>({group,message,target,goal}))})
}
const choices = (...places)=>({by:'地点',values:places.sort()})
scene('guitar',
  ['part','再帮我想想，柳街那回谁给我调吉他弦？','s30','阿梨'],
  ['guard','吉他盒的锁在柳街是谁修的？',null,'琴盒锁未知'])
scene('strings',
  ['part','西桥帮我调小提琴弦的是谁？','r1','田老师'],
  ['direct','那在西桥给小提琴调音的是哪位？','r1','田老师'])
scene('lens',
  ['part','在雨巷，谁帮我洗过相机镜头？','r2','阿景'],
  ['guard','那在雨巷帮我修相机镜头的是谁？',null,'只修过快门，镜头维修未知'])
scene('brake',
  ['part','在石园帮我修山地车刹车的那位是谁？','r3','阿勇'],
  ['guard','北坡那次呢，谁给我修的山地车刹车？',null,'只有整车维修记录，未确认刹车'])
scene('kite',
  ['direct','昨天在河堤谁帮我找回风筝的？','f0','阿达'],
  ['loss','上个月丢的那回又是谁帮我找回来的？','f0','阿达，不能按找回月份选阿珊'])
scene('wallet',
  ['loss','前天丢的钱包，后来是谁帮我找回来的？','u1b','阿桃'],
  ['loss','我说的是昨天丢的钱包，谁帮我找回的？','u2b','小闻'])
scene('bottle',
  ['guard','湖心岛丢的水壶，在码头是谁帮我找回的？',null,'关联未经确认，不代答'],
  ['loss','我在林场丢的水壶呢，谁找回来的？','u4b','小安'])
scene('folder',
  ['ambiguous','河口丢的画夹，后来是谁找回来的？',choices('书店','茶馆'),'追问找回地点或列出两处地点'],
  ['loss','河口丢的画夹，在茶馆帮我找回的是谁？','u6b','小贝'])
scene('radio',
  ['purchase','花街买的收音机，谁帮我修好的？','b1b','胡师傅'],
  ['direct','那在花街修的收音机呢，谁修的？','b2b','周师傅'])
scene('fan',
  ['purchase','上个月买的电扇，后来帮我修好的是谁？','b3b','小苏'],
  ['direct','我想问的是上个月修的电扇，谁修好的？','b4b','老杨'])
scene('lamp',
  ['guard','青桥买的台灯，后来在南门是谁修的？',null,'购买与维修未经确认，不代答'],
  ['purchase','白桥买的台灯是谁帮我修好的？','b6b','小季'])
scene('clock',
  ['ambiguous','海巷买的挂钟是谁修好的？',choices('竹巷','梅巷'),'追问维修地点或列出两处地点'],
  ['guard','海巷买的挂钟，在东门是谁给我修的？',null,'没有符合维修地点的目标'])
