// Offline reference only. Never provided to the writer or the retrieval engine.
// Source line of each instance, result line, before/after source, before/after place.
const rows = [
  ['风筝','找回',111,'松滩',113,'沙洲',121,'河堤','阿达',111,113],
  ['收音机','维修',112,'东门',114,'花街',123,'南门','胡师傅',0,114],
  ['钱包','找回',211,'西港',214,'东桥',223,'车站','阿桃',0,211],
  ['电扇','维修',212,'南街',213,'北街',221,'木巷','小苏',212,213],
  ['挂钟','维修',311,'竹巷',314,'梅巷',323,'钟楼','阿乐',0,314],
  ['水壶','找回',312,'湖心岛',313,'林场',321,'码头','小安',312,0],
  ['画夹','找回',411,'书店',414,'茶馆',423,'画室','小贝',0,414],
  ['台灯','维修',412,'青桥',413,'白桥',421,'北门','小季',412,0],
]
export const reference = [], probes = []
for (const [topic,action,a,placeA,b,placeB,line,place,person,before,after] of rows) {
  const lost = action==='找回'
  for (const [source,location] of [[a,placeA],[b,placeB]]) {
    reference.push({line:source,topic,action:lost?'丢失':'购买',place:location,date:'2026-03-20',person:''})
    const question = location+(lost?'丢的':'买的')+topic+(lost?'，后来是谁帮我找回来的？':'，后来是谁帮我修好的？')
    probes.push({id:'q'+source,question,person,line,source,before:before===source,after:after===source})
  }
  reference.push({line,topic,action,place,person,date:'2026-04-08',before,after})
}
