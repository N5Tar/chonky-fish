// Pure coarse-grained work-topic normalization, indexing, and lexical recall.
// No spec imports, storage I/O, host calls, or domain/language dictionaries.

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u
const ASCII_TOKEN = /[a-z0-9][a-z0-9_.-]*/g
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const PUNCT_AND_SPACE = /[\s\p{P}\p{S}]+/gu
const WORD_CHAR = /[a-z0-9]/i

const DEFAULT_MAX_TOPICS = 4
const DEFAULT_MAX_TOPIC_CHARS = 32
const DEFAULT_FOLLOW_UP_CHARS = 8
const DEFAULT_BRIDGE_CHARS = 36

const TOPIC_SWITCH_CUE = /(?:换个?(?:话题|主题|事|任务|问题)|聊点?别的|说点?别的|问个?别的|另外(?:一[个件项])?(?:问题|话题|任务|事)|题外话|先不(?:说|聊|管)这个|不聊这个|\b(?:switch|change|new|different|unrelated)\s+topic\b|\bsomething\s+else\b|\bby\s+the\s+way\b|\bside\s+note\b)/i
const CLAUSE_SPLIT = /[,，。！？!?；;、\n]+/
const ZH_ACK_CLAUSE = /^(?:嗯+|哦+|好(?:的|呀|啊|吧)?|行(?:吧|呀|啊)?|可以(?:的|啊|呀)?|没问题|明白(?:了)?|收到|同意|确认|照做|行了|对(?:的|啊)?|是(?:的|啊)?|没错|不对|不行|不是(?:这样|这个)?|算了|不用(?:了)?|重来|撤回|回退)$/
const ZH_CONT_CLAUSE = /^(?:(?:那|就|也|先|还|再)?(?:继续|接着(?:来|做|改|看|说|往下)?|往下(?:走|做|看|说)?|试一下|试试(?:看)?|开始(?:吧|做|改)?|做吧|改吧|弄吧|走吧|来吧|再(?:试|看|查|改|说|细|确认)(?:一下|一点|一版|一遍|看)?|展开(?:讲讲|说说|说明)?|详细(?:说说|讲讲|一点|点|说明)?|细说|然后呢|还有呢|下一步(?:呢|怎么[做搞弄])?|怎么(?:办|改|做|弄|查|测|处理|验证|排查|修)(?:呢|呀|啊)?|为什么(?:呢)?|啥意思|什么意思|再来一次|换一种)(?:吧|呀|啊|呢|吗)?)$/
const ZH_ANAPHORIC_CLAUSE = /^(?:(?:那|就|再|也|先|还)?(?:(?:这|那)(?:个|里|处|条|块|边|部分|样|种)|(?:刚才|刚刚|上面|之前)(?:那个|那条|说的)|上述|它)(?:提示|报错|错误|问题|地方|点|规则|方案|项|步骤|改动)?(?:呢|吗|吧|啊|怎么(?:办|改|做|弄|查|测|处理|验证|修)|为什么|对不对|行不行|能不能|可以吗|再改一下|也改一下|改一下|试一下|看看|看一下|展开(?:说说|讲讲)?|不对|保留|删掉|去掉)?)$/
const EN_CONT_CLAUSE = /^(?:ok(?:ay)?|yes|yep|yeah|sure|sounds good|go ahead|go on|continue|keep going|proceed|try it|let'?s try(?: it| that)?|do it|more|elaborate|explain|details?|why|how|what next|and then|next|again|retry|revert|undo|no|nope|not that)$/
const EN_ANAPHORIC_CLAUSE = /^(?:(?:what about|how about|and|why|how to fix|fix|try|check|update|keep|drop|remove)\s+)?(?:this|that|it|these|those|the above|same)(?:\s+(?:one|part|item|prompt|error|rule|step))?\??$/

export const workTopicKey = value => String(value ?? '').normalize('NFKC').trim().toLowerCase()

const stripPunct = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(PUNCT_AND_SPACE, '')

function fail(code = 'INVALID_WORK_TOPICS') {
  throw Object.assign(new Error(code), { code })
}

function isValidTopicString(value, maxChars, requireTrimmed) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxChars || CONTROL_CHARS.test(value)) return false
  return !requireTrimmed || value === trimmed
}

/**
 * Normalize and deduplicate a workTopics array.
 * - undefined stays undefined (legacy / unclassified).
 * - [] stays [] (explicitly general).
 * - Strict mode (persisted docs) requires already-trimmed, duplicate-free entries.
 */
export function normalizeWorkTopics(input, {
  maxItems = DEFAULT_MAX_TOPICS,
  maxChars = DEFAULT_MAX_TOPIC_CHARS,
  strict = false,
  code = 'INVALID_WORK_TOPICS',
} = {}) {
  if (input === undefined) return undefined
  if (!Array.isArray(input)) fail(code)
  const seen = new Set()
  const result = []
  for (const raw of input) {
    if (!isValidTopicString(raw, maxChars, strict)) fail(code)
    const value = raw.trim()
    const key = workTopicKey(value)
    if (seen.has(key)) {
      if (strict) fail(code)
      continue
    }
    seen.add(key)
    result.push(value)
  }
  if (result.length > maxItems) fail(code)
  return result
}

/**
 * Loss-tolerant deduplication for read-only display projection (after redaction).
 * Preserves [] vs undefined and never throws on redacted label expansion.
 */
export function dedupeWorkTopics(input) {
  if (!Array.isArray(input)) return undefined
  const seen = new Set()
  const result = []
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (!value || CONTROL_CHARS.test(value)) continue
    const key = workTopicKey(value)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/**
 * Order-insensitive equality that distinguishes undefined (unclassified) from [] (general).
 */
export function sameWorkTopics(a, b) {
  if (a === undefined || b === undefined) return a === b
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  const left = new Set(a.map(workTopicKey))
  const right = new Set(b.map(workTopicKey))
  if (left.size !== right.size) return false
  for (const key of left) if (!right.has(key)) return false
  return true
}

function entryTextParts(zone, entry) {
  if (zone === 'preferences') return { title: entry?.scope ?? '', body: entry?.rule ?? '' }
  if (zone === 'pitfalls') {
    return {
      title: entry?.scenario ?? '',
      body: [entry?.mistake ?? '', entry?.fix ?? ''].filter(Boolean).join(' '),
    }
  }
  if (zone === 'workflows') {
    return {
      title: entry?.trigger ?? '',
      body: Array.isArray(entry?.steps) ? entry.steps.join(' ') : '',
    }
  }
  return { title: '', body: '' }
}

export function collectWorkTopics(doc, zones = ['preferences', 'pitfalls', 'workflows']) {
  if (!doc) return []
  const byKey = new Map()
  for (const zone of zones) {
    const items = Array.isArray(doc[zone]) ? doc[zone] : []
    for (const entry of items) {
      if (!Array.isArray(entry?.workTopics)) continue
      for (const raw of entry.workTopics) {
        if (typeof raw !== 'string') continue
        const name = raw.trim()
        if (!name) continue
        const key = workTopicKey(name)
        if (!byKey.has(key)) byKey.set(key, name)
      }
    }
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b))
}

function splitIdentifierParts(token) {
  return token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_\s.-]+/)
    .map(part => part.toLowerCase())
    .filter(part => part.length >= 2)
}

function extractTerms(text) {
  const terms = new Set()
  if (typeof text !== 'string' || !text.trim()) return terms
  const raw = text.normalize('NFKC')
  const camelSplit = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  for (const match of camelSplit.matchAll(ASCII_TOKEN)) {
    const token = match[0]
    if (token.length >= 2) terms.add(token)
    for (const part of splitIdentifierParts(token)) terms.add(part)
  }
  const lower = raw.toLowerCase()
  for (const match of lower.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length === 1) continue
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2))
    }
  }
  return terms
}

function isAsciiIdentifier(term) {
  return /^[a-z0-9]+$/.test(term)
}

function containsTopicName(queryNorm, topicName) {
  const topicNorm = workTopicKey(topicName)
  if (!topicNorm || !queryNorm) return false
  if (!/^[a-z0-9][a-z0-9 _.-]*$/.test(topicNorm)) {
    return queryNorm.includes(topicNorm)
  }
  let idx = queryNorm.indexOf(topicNorm)
  while (idx >= 0) {
    const before = idx === 0 ? '' : queryNorm[idx - 1]
    const after = queryNorm[idx + topicNorm.length] ?? ''
    if ((!before || !WORD_CHAR.test(before)) && (!after || !WORD_CHAR.test(after))) return true
    idx = queryNorm.indexOf(topicNorm, idx + 1)
  }
  return false
}

function buildTopicIndex(doc, zones = ['preferences', 'pitfalls', 'workflows']) {
  const topics = new Map()
  if (!doc) return topics
  for (const zone of zones) {
    const items = Array.isArray(doc[zone]) ? doc[zone] : []
    for (const entry of items) {
      if (!Array.isArray(entry?.workTopics) || !entry.workTopics.length) continue
      const { title, body } = entryTextParts(zone, entry)
      const titleTerms = extractTerms(title)
      const bodyTerms = extractTerms(body)
      for (const raw of entry.workTopics) {
        if (typeof raw !== 'string') continue
        const name = raw.trim()
        if (!name) continue
        const key = workTopicKey(name)
        let bucket = topics.get(key)
        if (!bucket) {
          bucket = {
            key,
            name,
            nameTerms: extractTerms(name),
            titles: [],
            allTitleTerms: new Set(),
            bodyTerms: new Set(),
            allTerms: new Set(),
          }
          for (const term of bucket.nameTerms) bucket.allTerms.add(term)
          topics.set(key, bucket)
        }
        bucket.titles.push({ text: title, terms: titleTerms })
        for (const term of titleTerms) {
          bucket.allTitleTerms.add(term)
          bucket.allTerms.add(term)
        }
        for (const term of bodyTerms) {
          if (!bucket.nameTerms.has(term) && !bucket.allTitleTerms.has(term)) {
            bucket.bodyTerms.add(term)
          }
          bucket.allTerms.add(term)
        }
      }
    }
  }
  return topics
}

function computeTopicDf(topics) {
  const df = new Map()
  for (const bucket of topics.values()) {
    for (const term of bucket.allTerms) df.set(term, (df.get(term) ?? 0) + 1)
  }
  return df
}

function intersection(left, right) {
  const hits = new Set()
  for (const item of left) if (right.has(item)) hits.add(item)
  return hits
}

function isExplicitFollowUp(text) {
  const normalized = String(text ?? '').normalize('NFKC').trim().toLowerCase()
  if (!normalized) return false
  const clauses = normalized.split(CLAUSE_SPLIT).map(part => part.trim()).filter(Boolean)
  if (!clauses.length || clauses.length > 3) return false
  return clauses.every(clause =>
    ZH_ACK_CLAUSE.test(clause)
    || ZH_CONT_CLAUSE.test(clause)
    || ZH_ANAPHORIC_CLAUSE.test(clause)
    || EN_CONT_CLAUSE.test(clause)
    || EN_ANAPHORIC_CLAUSE.test(clause))
}

function isTopicSwitch(text) {
  return TOPIC_SWITCH_CUE.test(String(text ?? '').normalize('NFKC'))
}

function scoreTopicBucket(bucket, queryNorm, queryTerms, compactLen, df, topicCount) {
  const exactName = containsTopicName(queryNorm, bucket.name)
  const nameHits = intersection(queryTerms, bucket.nameTerms)
  const allTitleHits = intersection(queryTerms, bucket.allTitleTerms)
  const bodyHits = intersection(queryTerms, bucket.bodyTerms)
  // Do not count the same bigram twice when an entry title repeats part of the topic name.
  const hasDistinctTitleOrBodyHit = [...allTitleHits, ...bodyHits].some(term => !nameHits.has(term))

  let bestTitleHits = 0
  let bestTitleCoverage = 0
  for (const title of bucket.titles) {
    if (!title.terms.size) continue
    let count = 0
    for (const term of title.terms) if (queryTerms.has(term)) count++
    const coverage = count / title.terms.size
    if (count > bestTitleHits || (count === bestTitleHits && coverage > bestTitleCoverage)) {
      bestTitleHits = count
      bestTitleCoverage = coverage
    }
  }

  let hasUniqueIdHit = false
  let hasUniqueNameOrTitleHit = false
  for (const term of [...nameHits, ...allTitleHits]) {
    const unique = (df.get(term) ?? 0) === 1
    if (unique) hasUniqueNameOrTitleHit = true
    if (unique && isAsciiIdentifier(term) && term.length >= 4) hasUniqueIdHit = true
  }
  const hasNameIdHit = [...nameHits].some(term => isAsciiIdentifier(term) && term.length >= 3)

  const qualified = exactName
    || nameHits.size >= 2
    || (nameHits.size >= 1 && (hasDistinctTitleOrBodyHit || hasNameIdHit))
    || (allTitleHits.size >= 2 && bestTitleCoverage >= 0.5)
    || hasUniqueIdHit
    || (queryTerms.size === 1 && compactLen <= 6 && hasUniqueNameOrTitleHit)
    || (topicCount > 0 && compactLen <= 3 && compactLen >= 2 && hasUniqueNameOrTitleHit)

  if (!qualified) return 0

  const idf = term => Math.log(1 + (topicCount + 0.5) / ((df.get(term) ?? 1) + 0.5))
  let score = exactName ? 100 : 0
  for (const term of nameHits) score += 4 * idf(term)
  for (const term of allTitleHits) score += 2.5 * idf(term)
  for (const term of bodyHits) score += 1 * idf(term)
  return score
}

export function matchWorkTopics(doc, text, {
  maxActive = DEFAULT_MAX_TOPICS,
  zones = ['preferences', 'pitfalls', 'workflows'],
} = {}) {
  if (typeof text !== 'string' || !text.trim()) return []
  const topics = buildTopicIndex(doc, zones)
  if (!topics.size) return []
  const df = computeTopicDf(topics)
  const queryNorm = workTopicKey(text)
  const queryTerms = extractTerms(text)
  const compactLen = stripPunct(text).length
  const ranked = []
  for (const bucket of topics.values()) {
    const score = scoreTopicBucket(bucket, queryNorm, queryTerms, compactLen, df, topics.size)
    if (score > 0) ranked.push({ name: bucket.name, key: bucket.key, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return ranked.slice(0, maxActive).map(item => item.name)
}

export function resolveActiveWorkTopics(doc, text, previousTopics = [], {
  maxActive = DEFAULT_MAX_TOPICS,
  maxFollowUpChars = DEFAULT_FOLLOW_UP_CHARS,
  maxBridgeChars = DEFAULT_BRIDGE_CHARS,
  zones = ['preferences', 'pitfalls', 'workflows'],
} = {}) {
  const topics = buildTopicIndex(doc, zones)
  if (!topics.size) return []
  const validPrevious = []
  const seenPrev = new Set()
  for (const raw of Array.isArray(previousTopics) ? previousTopics : []) {
    const key = workTopicKey(raw)
    const bucket = topics.get(key)
    if (bucket && !seenPrev.has(key)) {
      seenPrev.add(key)
      validPrevious.push(bucket)
    }
  }
  if (typeof text !== 'string' || !text.trim()) {
    return validPrevious.slice(0, maxActive).map(bucket => bucket.name)
  }
  const direct = matchWorkTopics(doc, text, { maxActive, zones })
  if (direct.length) return direct
  if (!validPrevious.length) return []
  if (isTopicSwitch(text)) return []

  const df = computeTopicDf(topics)
  const queryTerms = extractTerms(text)
  const compactLen = stripPunct(text).length
  if (compactLen <= maxBridgeChars) {
    const bridged = validPrevious.filter(bucket => {
      for (const term of queryTerms) {
        if (bucket.allTerms.has(term) && (df.get(term) ?? 0) === 1) return true
      }
      return false
    })
    if (bridged.length) return bridged.slice(0, maxActive).map(bucket => bucket.name)
  }
  if (compactLen > 0 && compactLen <= Math.max(maxFollowUpChars, maxBridgeChars) && isExplicitFollowUp(text)) {
    return validPrevious.slice(0, maxActive).map(bucket => bucket.name)
  }
  return []
}

export function resolveSessionWorkTopics(doc, priorTexts = [], currentTexts = [], options = {}) {
  let active = []
  for (const text of priorTexts) {
    active = resolveActiveWorkTopics(doc, text, active, options)
  }
  for (const text of currentTexts) {
    active = resolveActiveWorkTopics(doc, text, active, options)
  }
  return active
}

export function matchesActiveWorkTopics(entryWorkTopics, activeTopicKeys) {
  // Legacy entries (undefined) and general entries ([]) always stay active until organized.
  if (!Array.isArray(entryWorkTopics) || entryWorkTopics.length === 0) return true
  if (!activeTopicKeys || activeTopicKeys.size === 0) return false
  for (const topic of entryWorkTopics) {
    if (activeTopicKeys.has(workTopicKey(topic))) return true
  }
  return false
}
