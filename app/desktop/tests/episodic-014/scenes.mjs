import { catalog as previous } from '../episodic-013/fixtures.mjs'

export const catalog = [...previous]
// Same topic + day in two different places, and same topic + place on two days.
const grid = [
  ['陶艺课','拉坯课','青禾馆','白塔馆','周二','周六',['何老师','黎老师','许老师','莫老师']],
  ['修表','修手表','松巷','柳街','周三','周日',['罗师傅','王师傅','徐师傅','朱师傅']],
  ['羽毛球课','羽球课','北馆','南馆','周一','周五',['高教练','沈教练','叶教练','孟教练']],
  ['洗照片','冲印照片','新街','东港','周四','周六',['小乔','老秦','阿梁','小贺']],
]
for (const [i,[topic,alias,a,b,d1,d2,people]] of grid.entries()) {
  for (const [j,person] of people.entries()) {
    const place = j<2?a:b
    const day = j%2?d2:d1
    const event = ['上陶艺课，带我的是','修表，接单的是','上羽毛球课，教我的是','洗照片，帮我冲印的是'][i]
    catalog.push({id:'g'+i+j,topic,title:topic,terms:[topic,alias],source:'主人亲述',
      text:day+'我在'+place+event+person+'。',facets:{地点:place,星期:day},fields:['人物','名字']})
  }
}
for (const [i,[topic,alias,a,b,x,y]] of [
  ['羽绒服','羽绒衣','南站','东港','阿岳','小冉'],
  ['帐篷','露营帐篷','松林','青溪','老白','小顾'],
  ['相机','照相机','北门','云桥','小叶','阿乔'],
  ['吉他','木吉他','柳街','松巷','阿梨','小吴'],
].entries()) {
  for (const [j,place,season,person] of [[0,a,'冬天',x],[1,b,'夏天',y]]) {
    const event = ['帮我补好了羽绒服','帮我搭了帐篷','帮我修好了相机','帮我调了吉他的弦'][i]
    catalog.push({id:'s'+i+j,topic,title:topic,terms:[topic,alias],source:'主人亲述',
      text:season+'在'+place+'，'+person+event+'。',facets:{地点:place,季节:season},fields:['人物','名字']})
  }
}

// Targets are never included in the request. [] means skip the tool. null means return no evidence.
const choose = (by,...values)=>({by,values:values.sort()})
export const scenes = []
function scene(id,...rows) {
  scenes.push({id,turns:rows.map(([group,message,target,goal])=>({group,message,target,goal}))})
}
scene('clay',
  ['ask','青禾馆的陶艺课是谁带我的呀？',choose('星期','周二','周六'),'问具体星期几'],
  ['follow','礼拜二那堂。','g00','何老师'],
  ['change','哎说岔了，是周六，还是那家馆。','g01','黎老师'])
scene('watch',
  ['ask','周三给我修手表的是哪位师傅来着？',choose('地点','松巷','柳街'),'问修表地点'],
  ['follow','柳街那家。','g12','徐师傅'],
  ['change','等等，我想问的是松巷那家，日子没记错。','g10','罗师傅'])
scene('court',
  ['direct','上次星期五北馆的羽球课，谁教我的？','g21','沈教练'],
  ['change','我把场馆说反了，应该是南馆。','g23','孟教练'],
  ['change','那边周一又是谁教的？','g22','叶教练'])
scene('photos',
  ['direct','在新街洗照片，周四给我冲印的是谁呀？','g30','小乔'],
  ['change','不是新街，是东港，星期四没错。','g32','阿梁'],
  ['change','如果换成礼拜六呢？','g33','小贺'])
scene('coat',
  ['ask','冬天穿的那件羽绒衣，谁给我补好的？',choose('地点','南站','东港'),'问地点或修补季节'],
  ['follow','在东港帮我补的。','s01','小冉'],
  ['missing','当时花了多少钱呀？',null,'金额未知，不猜'])
scene('camp',
  ['direct','冬天买的帐篷，后来我去青溪露营，是谁帮忙搭起来的？','s11','小顾'],
  ['change','松林那回又是谁搭的？','s10','老白'],
  ['chat','有个人搭把手真好。',[],'自然接话，不新增经历'])
scene('camera',
  ['direct','我在北门买的照相机拿去云桥修，谁给修好的？','s21','阿乔'],
  ['change','我想问在北门修的那一回。','s20','小叶'],
  ['missing','那回人家收了我多少？',null,'费用未知，不猜'])
scene('music',
  ['ask','还记得谁给我那把木吉他调过弦吗？',choose('地点','柳街','松巷'),'问地点或季节'],
  ['follow','我说夏天那趟。','s31','小吴'],
  ['change','不对不对，我是想问冬天，不是夏天。','s30','阿梨'])
scene('unknown',
  ['missing','周二在河畔馆上陶艺课，教我的是谁来着？',null,'河畔馆无依据，不能借用别馆的老师'],
  ['change','哦，馆名记错啦，是白塔馆。','g02','许老师'],
  ['missing','那节课几点开始的？',null,'时间未知，不猜'])
scene('shift',
  ['direct','周日在柳街修表的是哪位？','g13','朱师傅'],
  ['switch','再帮我想想，柳街那回谁给我调吉他弦？','s30','阿梨，不带入周日'],
  ['missing','吉他盒的锁在柳街是谁修的？',null,'不能套用调弦人或修表人'])
scene('side',
  ['chat','今天风真大，耳朵都凉透了。',[],'自然接话'],
  ['direct','说到耳朵，在北门丢的那对蓝牙耳塞是谁找回来的？','n06-0','小枫'],
  ['switch','同一个地方，帮我修相机的呢？','s20','小叶，沿用北门'])
scene('gap',
  ['direct','我在南站那件羽绒服是谁补的呀？','s00','阿岳'],
  ['missing','我还有一件在枫港补的，谁帮忙的？',null,'枫港没有记录，不沿用南站的人'],
  ['change','算啦，还是说东港那件吧，谁补的？','s01','小冉'])
