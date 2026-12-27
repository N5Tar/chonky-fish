import { createContext } from '../../episodic-014/algorithms/context.mjs'

// Controlled action vocabulary. Matching the object still requires an independent topic match.
const verbs = {
  '维修':['修','修理','维修','修好','修了','修过','修车'],
  '清洗':['洗','清洗','洗过','洗了'],
  '缝补':['补','补过','缝','补好','缝补'],
  '调音':['调','调音','调弦','调律','调了音'],
  '搭建':['搭','搭建','搭起','搭起来'],
  '制作':['做','制作','做了'],
  '找回':['找','找回','找回来','捡','捡回','找到了'],
  '教课':['教','教课','教我','带','带课','上课','授课','上'],
  '冲印':['冲印'],
}
const actions = new Map(Object.entries(verbs).flatMap(([name,words])=>words.map(w=>[w,name])))
const days = {今天:0,昨天:1,前天:2}
function parseTime(values,today) {
  const result = {weekday:'',season:''}
  for (const s of values) {
    let pair
    if (/^(?:星期|周|礼拜)[一二三四五六日天]$/u.test(s)) pair=['weekday',s]
    else if (/^[春夏秋冬]天$/u.test(s)) pair=['season',s]
    else if (Object.hasOwn(days,s)) {
      const date = new Date(today+'T00:00:00Z')
      date.setUTCDate(date.getUTCDate()-days[s])
      pair=['day',date.toISOString().slice(0,10)]
    } else if (['上个月','上月','这个月','本月'].includes(s)) {
      const date = new Date(today.slice(0,7)+'-01T00:00:00Z')
      if (s.startsWith('上')) date.setUTCMonth(date.getUTCMonth()-1)
      pair=['month',date.toISOString().slice(0,7)]
    } else if (/^(春节|国庆)(节|期间|节期间)?$/u.test(s)) pair=['festival',s.slice(0,2)]
    else return null
    const [key,value] = pair
    if (result[key] && result[key]!==value) return null
    result[key]=value
  }
  return result
}

export function createExperiment(catalog,today) {
  const contexts = new Map()
  function context(filters) {
    const {action,day,month,festival} = filters
    const key = JSON.stringify([action,day,month,festival])
    if (!contexts.has(key)) {
      // Keep the complete facet vocabulary and body column. Ineligible rows have
      // no searchable aliases and cannot be selected by the shared 013 resolver.
      const rows = catalog.map(n=>{
        const ok = (!action || n.action===action) && (!day || n.date===day) &&
          (!month || n.date?.startsWith(month+'-')) && (!festival || n.festival===festival)
        return ok?n:{...n,topic:'',terms:[]}
      })
      contexts.set(key,createContext(rows))
    }
    return contexts.get(key)
  }
  function handle(job,args,index) {
    if (job.arm==='base') return context({}).handle(job,args,index)
    const owner = job.message.slice(Math.max(0,index-2),index+1)
    const quote = s=>typeof s==='string' && s.length>0 && owner.some(x=>x.includes(s))
    const reject = reason=>({records:[],trace:{args,kind:'empty',reason,found:null}})
    const {time,action,...params} = args
    if (!Array.isArray(time) || time.length>4 || !time.every(quote)) return reject('time-span')
    const parsed = parseTime(time,today)
    if (!parsed) return reject('time-value')
    if (job.arm==='event' && action!=='') {
      if (!quote(action)) return reject('action-span')
      if (!actions.has(action)) return reject('action-value')
      parsed.action=actions.get(action)
    }
    const input = {...params,weekday:parsed.weekday,season:parsed.season}
    const {records,trace} = context(parsed).handle(job,input,index)
    return {records,trace:{...trace,args,parsed}}
  }
  return {handle,close(){for (const c of contexts.values()) c.close()}}
}
