// Offline labels. A helper may occur twice, so match the event, not just the person.
const sources=[
  [111,'雨伞','南园','北门','丢失'],[113,'保温杯','海湾','枫桥','丢失'],
  [211,'吉他','琴街','柳巷','购买'],
  [311,'台灯','青岭','溪口','购买'],[313,'水壶','兰亭','桃林','丢失'],
  [411,'笔袋','竹园','松湖','丢失'],[413,'电扇','云街','石桥','购买'],
]
const outcomes=[
  [121,'雨伞','小雨','前台',0,112,112,112],
  [122,'保温杯','阿蓝','车站',113,113,113,113],
  [221,'吉他','老何','东馆',211,211,211,211],
  [222,'吉他','老何','西馆',212,0,0,212],
  [321,'台灯','小兰','南门',311,0,0,312],
  [322,'水壶','小青','步道',314,0,0,0],
  [421,'笔袋','阿黎','图书馆',0,0,0,411],
  [422,'电扇','老顾','花市',414,414,414,413],
]
export const origins=sources.flatMap(([line,topic,a,b,action])=>[a,b].map((place,i)=>({
  line:line+i,topic,place,action,date:'2026-03-15',person:'',
})))
export const targets=outcomes.map(([line,topic,person,place,initial,revised,noise,final])=>({
  line,topic,person,place,initial,revised,noise,final,date:'2026-03-24',
  action:origins.find(o=>o.topic===topic).action==='购买'?'维修':'找回',
}))
export function expected(phase) {
  return [...origins.map(e=>({...e,prior:0})),...targets.map(e=>({...e,prior:e[phase]}))]
}
export const probes=origins.map(e=>({
  id:'q'+e.line,
  question:e.place+(e.action==='购买'?'买的':'丢的')+e.topic+(e.action==='购买'?'是谁修好的？':'是谁帮我找回来的？'),
}))
export const tested=['initial','noise','final']
