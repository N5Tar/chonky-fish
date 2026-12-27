// 005 固定检索题与对照语料。输出仅含虚构笔记，供 CPU 基准读取。
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import cases from './episodic-cases.mjs'
import { title, updateNote } from './episodic-reliability.mjs'

const variants = {
  hint: ['家里那只差点溜出去时谁提醒了我', '东西卡在夹缝里那回谁带工具来救急',
    '屋里突然一片黑的时候谁帮我照亮了', '旅行箱不见那次是谁给我寻回来的',
    '爬山找不到路时谁领我回去的', '那回进不了屋是谁帮忙的', '做小生意时遮阳的架子垮了谁来搭把手'],
  intent: ['我决定离开现在的工作了吗', '搬去别的地方生活这事定了吗', '我下决心接一只小狗回家了吗',
    '自己当老板做生意的事敲定了吗', '继续念硕士的事有定论了吗', '我确定要去练乐器了吗',
    '置办一套自己的住处这事定了吗', '去海外这件事我下决心了吗', '我决定和另一半领证了吗', '参加长跑比赛这事定下来了吗'],
  preference: ['早上第一顿我爱吃喝什么', '现在上下班我怎么走', '我最近看什么类型的书', '我现在爱听哪一类歌',
    '我现在喜欢怎么锻炼', '大家一起吃饭我最想吃什么', '放长假我最想去哪儿玩', '送我哪种花最合心意',
    '我最中意哪个颜色', '我更喜欢哪种小朋友玩的东西'],
  correction: ['家里的喵星人叫什么', '我在哪个月过生辰', '我的老家在哪儿', '谁是带队的人', '开会地点最后改成哪儿了',
    '飞机班次最后确认的是哪个', '那幅美术作品叫什么', '那株花卉怎么称呼', '那所学校全称是什么', '那本著作最后定的标题是什么'],
  similar: ['万物复苏的季节谁给我送回了雨具', '在首都谁把我落下的雨具拿回来了', '等车时丢的雨具是谁拿回来的',
    '杭州那片湖边遗忘的雨具是谁归还的', '休息日谁把雨具还给我了', '新年刚开始那会儿谁把雨具拿回来了'],
}
const docs = [], queries = []
for (const item of cases.filter(c => c.mode === 'recall')) {
  const id = docs.length
  const variant = variants[item.kind].shift()
  assert.ok(variant)
  docs.push([title(item), item.turns.reduce(updateNote, '')])
  queries.push({ id, key: item.id, original: item.query, variant: variant + '？' })
}
assert.equal(docs.length, 43)
assert.ok(Object.values(variants).every(v => !v.length))

// 每条干扰经历属另一位虚构人物，不重复目标主人的事实。
const people = '阿南 小齐 老汪 晓晴 苏姐 安然 小莫 老范 阿远 小茜 大毛 阿洛 小乐 阿成 老石 小陶 阿柯 小夏 小乔 小雷'.split(' ')
const places = '社区 图书馆 公园 车站 机场 东湖 码头 学校 花店 海边'.split(' ')
const stories = [
  '早餐|聊起豆浆和咖啡的价格', '读书|借走了一本关于音乐的传记', '徒步|在山里找到了落下的背包',
  '送伞|下雨时拿来一把新伞', '宠物|帮流浪猫找了新家', '工作|考虑换城市工作还没决定',
  '聚会|说周末想约大家去吃火锅', '出行|在手机上查了回家的地铁', '照明|停电时帮忙修了应急灯',
  '学习|听了一场关于读研的讲座', '住房|看了租房和买房的介绍', '鲜花|给妈妈买了百合花',
  '演出|聊起学琴的第一天', '比赛|参加长跑前找队长拿了号码牌', '家庭|给家乡的朋友写生日贺卡',
  '出国|帮同事找到了航班信息', '绘画|用紫色画了雨中的城市', '动物|讨论小狗的名字',
  '闲聊|说起童年最喜欢的玩具', '旅行|给志愿者送来丢失的行李', '手工|给书架加了一把锁',
  '运动|练习游泳后准备去吃饭', '拍照|用手机拍了山里的云', '节日|为结婚的朋友挑选礼物',
  '生意|跟邻居聊起开店时的经历',
].map(s => s.split('|'))
for (let i = 0; docs.length < 10000; i++) {
  const k = (i * 7919 + 37) % 10000
  const who = people[k % 20], where = places[Math.floor(k / 20) % 10]
  const [topic, action] = stories[Math.floor(k / 200) % 25]
  const when = k < 5000 ? '春天' : '冬天'
  docs.push(['见闻-' + topic + '-' + when + where + who, '主人说「' + when + '在' + where + '碰见' + who + '，对方' + action + '。」'])
}
for (const field of [0, 1]) assert.equal(new Set(docs.map(d => d[field])).size, 10000)
const dir = new URL('../../../.ai/episodic-005/', import.meta.url)
mkdirSync(dir, { recursive: true })
writeFileSync(new URL('corpus.json', dir), JSON.stringify({ docs, queries }))
console.log(docs.length, queries.length)
