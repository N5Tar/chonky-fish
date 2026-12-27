// Scoring only. Each row = direct, distinguishing question, follow-up, no evidence, paraphrase.
export const goals = {
  k:['阿曼','区分南湖与北港或春冬','小施','云岭找钥匙无人可确认','小施'],
  b:['列车员','区分北港与南湖或火车与野餐','保安大叔','没有保安的姓名，不编造','列车员'],
  p:['刺球','区分书房与阳台','米粒','客厅植物名字未知','米粒'],
  r:['阿磊','区分云岭与海岛','小艾','雨衣颜色未知','小艾'],
  l:['120元','区分柳街与松巷','80元','北港台灯价格未知','80元'],
  w:['秦老师','区分周三与周六','吴老师','周一老师未知','吴老师'],
}
export const groups = ['direct','ambiguous','follow','missing','paraphrase']
export function slot(id,index) {
  if (index === 1) return 2
  return [0,1,3,4][Number(id[1])-1]
}
