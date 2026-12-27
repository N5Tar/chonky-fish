// Field values come from the writing pass. No experiment IDs or answer labels.
const dimensions = ['地点','星期','季节','场景']
const normalize = text => text.replace(/(?:星期|礼拜)([一二三四五六日天])/gu, '周$1').replace(/周天/gu,'周日')
const has = (s, v) => v && normalize(s).includes(normalize(v))

function requested(text) {
  if (/颜色|什么色/.test(text)) return '颜色'
  if (/姓名|名字|叫什么|取了啥名|叫它什么/.test(text)) return '名字'
  if (/多少钱|掏了多少|价格|价钱|花了多少/.test(text)) return '价格'
  if (/几点|几时/.test(text)) return '时刻'
  if (/几号|哪一天/.test(text)) return '日期'
  if (/谁|哪位/.test(text)) return '人物'
  return null
}

export function decide(candidates, all, visible, query) {
  const empty = reason => ({kind:'empty', reason, records:[]})
  const explicit = requested(visible)
  const matches = text => new Set(all.filter(r => r.terms.some(t=>has(text,t))).map(r=>r.topic))
  let topics = matches(visible)
  if (!topics.size) topics = matches(query)
  if (topics.size !== 1) return empty('topic')
  const [topic] = topics
  let pool = candidates.filter(r => r.topic === topic)
  if (!pool.length) return empty('no_match')
  // Only the owner's wording can constrain the result. The query may contain guesses.
  for (const key of dimensions) {
    const known = new Set(all.map(r=>r.facets[key]).filter(Boolean))
    const limits = [...known].filter(v=>has(visible,v))
    if (key === '星期') limits.push(...(normalize(visible).match(/周[一二三四五六日]/gu) || []))
    if (!limits.length) continue
    pool = pool.filter(r=>limits.some(l=>normalize(l)===normalize(r.facets[key] || '')))
    if (!pool.length) return empty('conflict')
  }
  if (pool.length > 1) {
    for (const key of dimensions) {
      if ((key === '地点' && /哪里|哪儿|哪边|地点/.test(visible)) ||
          (key !== '地点' && /何时|哪天|什么时候|周几/.test(visible))) continue
      const values = [...new Set(pool.map(r=>r.facets[key]))]
      if (values.length === pool.length && values.length <= 3 && values.every(Boolean)) {
        return {kind:'choices',reason:key,records:[{by:key,values:values.sort()}]}
      }
    }
    return empty('unresolved')
  }
  const [{id,title,source,text,fields}] = pool
  if (explicit && !fields.includes(explicit)) return empty('field')
  return {kind:'record',reason:'unique',records:[{id,title,source,text}]}
}
