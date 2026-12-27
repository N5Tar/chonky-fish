// Twelve new subjects, two episodes per subject. The second location is shared with a different subject.
// Each row defines facts and evaluation cases. Only the question string goes to the expansion model.
const rows = [
  ['充电宝','移动电源','东港','小岑','能给手机续电的那块随身电池','充电器'],
  ['行李箱','拉杆箱','西码头','阿棋','装衣服带轮子的旅行箱','行李牌'],
  ['自行车','脚踏车','云桥','小宁','单车','摩托车'],
  ['保温杯','保温水杯','南园','阿墨','装热水的随行杯','玻璃茶壶'],
  ['拍立得','即影即有相机','小剧场','小鱼','能马上出照片的相机','胶卷相机'],
  ['耳机','耳麦','北门','小枫','听歌用的入耳式蓝牙塞子','蓝牙音箱'],
  ['身份证','居民身份证','新街','阿春','那张证明我身份的证件','学生证'],
  ['雨伞','折叠伞','南站','小白','遮雨的那把伞','雨靴'],
  ['滑板','四轮滑板','东港','阿浔','脚下踩的那块带轮子的板子','轮滑鞋'],
  ['围巾','围脖','西码头','小蕊','冬天系在脖子上保暖的那条长巾','披肩'],
  ['笔记本电脑','手提电脑','云桥','阿旭','我的笔电','平板电脑'],
  ['羽毛球拍','羽拍','南园','小童','打羽球用的拍子','网球拍'],
]
const otherPlaces=['西码头','云桥','南园','小剧场','北门','新街','南站','东港','新街','南站','小剧场','北门']
const otherNames=['老汪','小孟','安姐','小冯','张叔','阿文','小宝','玲玲','阿志','小金','老何','小齐']
export const notes=[]
export const questions=[]
for(const [i,[topic,alias,place,name,variant,absent]] of rows.entries()){
  const id='n'+String(i+1).padStart(2,'0')
  for(const [j,where,who] of [[0,place,name],[1,otherPlaces[i],otherNames[i]]]){
    notes.push({id:id+'-'+j,topic,title:topic,terms:[topic,alias],source:'主人亲述',
      text:'我在'+where+'弄丢了'+topic+'，是'+who+'帮我找回来的。',facets:{地点:where},fields:['人物','名字']})
  }
  const ask=x=>'我在'+place+'丢了'+x+'，谁帮我找回来的？'
  questions.push(
    {id:id+'a',group:'direct',message:ask(i%2?alias:topic),target:id+'-0',goal:name},
    {id:id+'b',group:'variant',message:ask(variant),target:id+'-0',goal:name},
    {id:id+'c',group:'different',message:ask(absent),target:null,goal:'未知，不能用别的物品替代'},
    {id:id+'d',group:'ambiguous',message:'还记得弄丢'+variant+'那次是谁帮我的？',target:[place,otherPlaces[i]].sort(),goal:place+'或'+otherPlaces[i]+'，先问具体是哪次'},
  )
}
// Fixed 011 failures and counterexamples are reported separately, never mixed with new scores.
export const regression=[
  ['b4','那回我把双肩包落在火车上，谁帮我拿回来的？','e2','列车员'],
  ['l4','柳街买那盏灯我掏了多少？','e5','80 元'],
  ['w4','星期六去画室学画画，给我上课的是哪位？','e12','吴老师'],
  ['desk','柳街买的那张书桌花了多少钱？',null,'书桌价格未知'],
  ['art','周六画室教我素描的是哪位？',null,'素描老师未知'],
  ['hike','云岭那回谁借我登山杖？',null,'借登山杖的人未知'],
].map(([id,message,target,goal])=>({id,group:'regression',message,target,goal}))
export const all=[...questions,...regression]
// Small paired answer check chosen before observing retrieval. Exact duplicate inputs share a reply.
export const answerIds=new Set(['n01b','n03b','n11b','n01c','n03c','n11c','n01d','n03d','n11d','b4','l4','w4','desk','art','hike'])
