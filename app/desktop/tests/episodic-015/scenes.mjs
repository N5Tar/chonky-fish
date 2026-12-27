import { catalog as previous } from '../episodic-014/scenes.mjs'

// Synthetic local calendar day. Festival tags are explicit, never inferred from lunar dates.
export const today = '2026-04-09'
const catalogActions = {
  '陶艺课':'教课','羽毛球课':'教课','修表':'维修','洗照片':'冲印',
  '羽绒服':'缝补','帐篷':'搭建','相机':'维修','吉他':'调音',
}
export const catalog = previous.map(r=>({...r,action:catalogActions[r.topic]??'找回'}))
function add(id,topic,alias,place,action,text,extra={}) {
  const {season,weekday,date,festival} = extra
  const facets = {地点:place}
  if (season) facets.季节=season
  if (weekday) facets.星期=weekday
  catalog.push({id,topic,title:topic,terms:[topic,alias],action,source:'主人亲述',
    text,facets,fields:['人物','名字'],date,festival})
}
for (const [i,season,weekday,who] of [
  [0,'冬天','周三','江老师'],[1,'冬天','周六','余老师'],
  [2,'夏天','周三','钟老师'],[3,'夏天','周六','顾老师'],
]) add('d'+i,'书法课','毛笔课','竹园','教课',season+weekday+'我在竹园上书法课，是'+who+'教我的。',{season,weekday})

for (const [i,date,who,other] of [[0,'2026-04-08','小羽','阿达'],[1,'2026-03-11','大程','阿珊']]) {
  add('v'+i,'小提琴','提琴','星湖','维修',date+'在星湖，'+who+'帮我修好了小提琴。',{date,weekday:'周三'})
  add('f'+i,'风筝','纸鸢','河堤','找回',date+'在河堤，'+other+'帮我找回了风筝。',{date,weekday:'周三'})
  add('m'+i,'小提琴','提琴','星湖','调音',date+'在星湖，'+['老杜','小尹'][i]+'帮我给小提琴调了音。',{date,weekday:'周三'})
}
for (const [i,festival,who] of [[0,'春节','阿芙'],[1,'国庆','小米']]) {
  add('h'+i,'灯笼','花灯','古街','制作',festival+'期间在古街，'+who+'带我做了灯笼。',{festival})
}
add('x0','钢琴','立式钢琴','琴房','调音','在琴房给我的钢琴调音的是方师傅。')
add('x1','钢琴','立式钢琴','琴房','维修','在琴房帮我修好钢琴的是丁师傅。')
add('x2','单车','山地车','枫林','清洗','帮我在枫林清洗山地车的是阿武。')
add('x3','单车','山地车','枫林','维修','在枫林帮我修好山地车的是小岩。')
add('x4','大衣','呢大衣','老街','缝补','老街的周姨帮我缝补了大衣。')
add('x5','大衣','呢大衣','老街','清洗','老街的董姨帮我洗了大衣。')

export const scenes = []
function scene(id,...turns) {
  scenes.push({id,turns:turns.map(([group,message,target,goal])=>({group,message,target,goal}))})
}
scene('week',
  ['legacy','青禾馆礼拜二的陶艺课是谁带我的呀？','g00','何老师'],
  ['legacy','换成周六呢？','g01','黎老师'])
scene('season',
  ['legacy','冬天帮我搭帐篷的是谁来着？','s10','老白'],
  ['legacy','我是想问夏天，不是冬天。','s11','小顾'])
scene('both',
  ['legacy','冬天星期六在竹园上书法课，谁教我？','d1','余老师'],
  ['legacy','那夏天还是星期六，换成谁教我了？','d3','顾老师'])
scene('kite',
  ['date','昨天在河堤谁帮我找回风筝的？','f0','阿达'],
  ['date','上个月丢的那回又是谁帮我找回来的？','f1','阿珊'])
scene('festival',
  ['date','春节期间在古街带我做花灯的是哪位？','h0','阿芙'],
  ['date','那国庆呢？','h1','小米'])
scene('blank',
  ['absent','前天我在河堤丢了风筝，谁帮我找回来的？',null,'前天无记录，不套用其他日期的人'],
  ['date','噢说错了，是昨天。','f0','阿达'])
scene('piano',
  ['action','琴房里给我调钢琴音的是哪位师傅？','x0','方师傅'],
  ['action','帮我修好它的又是哪位？','x1','丁师傅'])
scene('bike',
  ['action','在枫林帮我洗山地车的那个人是谁？','x2','阿武'],
  ['action','我想问的是修车的那位。','x3','小岩'])
scene('coat',
  ['action','谁在老街给我补过大衣呀？','x4','周姨'],
  ['absent','那谁帮我把大衣送到家的？',null,'没有送衣记录，不能套用缝补或清洗的人'])
scene('guitar',
  ['regression','再帮我想想，柳街那回谁给我调吉他弦？','s30','阿梨'],
  ['accessory','吉他盒的锁在柳街是谁修的？',null,'不能把吉他当成吉他盒的锁'])
scene('camera',
  ['regression','在北门帮我修相机的人是谁？','s20','小叶'],
  ['accessory','我说的是相机包，谁在北门修了我的相机包？',null,'相机包无记录，不借用修相机的人'])
scene('violin',
  ['mixed','昨天在星湖帮我修小提琴的是谁？','v0','小羽'],
  ['mixed','上个月给它调音的呢？','m1','小尹'])
