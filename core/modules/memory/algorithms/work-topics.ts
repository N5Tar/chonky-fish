// Pure coarse-grained work-topic normalization, indexing, and lexical recall.
// No spec imports, storage I/O, host calls, or domain/language dictionaries.
import type {
  EpisodeError,
  ResidentDocumentInput,
  ResidentZone,
  WorkTopicMatchOptions,
  WorkTopicOptions,
  WorkTopicResolveOptions,
} from '../types.ts'

export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

const ASCII_TOKEN = /[a-z0-9][a-z0-9_.-]*/g
const TOKEN_SEPARATOR = /[_.-]+/
const CAMEL_BOUNDARY = /([a-z0-9])([A-Z])/g
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const PUNCT_AND_SPACE = /[\s\p{P}\p{S}]+/gu
const WORD_CHAR = /[a-z0-9]/i
const ASCII_ALNUM = /^[a-z0-9]+$/
const ASCII_TOPIC_NAME = /^[a-z0-9][a-z0-9 _.-]*$/

const DEFAULT_ZONES: readonly ResidentZone[] = ['preferences', 'pitfalls', 'workflows']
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

interface TopicTitleRecord {
  text: string
  terms: Set<string>
}

interface TopicBucket {
  key: string
  name: string
  nameTerms: Set<string>
  titles: TopicTitleRecord[]
  allTitleTerms: Set<string>
  bodyTerms: Set<string>
  allTerms: Set<string>
}

interface CompiledTopicIndex {
  topics: Map<string, TopicBucket>
  df: Map<string, number> | null
}

export const workTopicKey = (value: unknown): string => String(value ?? '').normalize('NFKC').trim().toLowerCase()

const stripPunctFromNorm = (normalized: string): string => normalized.replace(PUNCT_AND_SPACE, '')

function fail(code = 'INVALID_WORK_TOPICS'): never {
  const error: EpisodeError = Object.assign(new Error(code), { code })
  throw error
}

function isValidTopicString(value: unknown, maxChars: number, requireTrimmed: boolean): value is string {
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
export function normalizeWorkTopics(
  input: unknown,
  {
    maxItems = DEFAULT_MAX_TOPICS,
    maxChars = DEFAULT_MAX_TOPIC_CHARS,
    strict = false,
    code = 'INVALID_WORK_TOPICS',
  }: WorkTopicOptions = {},
): string[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input)) fail(code)
  const seen = new Set<string>()
  const result: string[] = []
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
export function dedupeWorkTopics(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined
  const seen = new Set<string>()
  const result: string[] = []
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
export function sameWorkTopics(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  const left = new Set(a.map(workTopicKey))
  const right = new Set(b.map(workTopicKey))
  if (left.size !== right.size) return false
  for (const key of left) if (!right.has(key)) return false
  return true
}

function entryTextParts(
  zone: ResidentZone,
  entry: { scope?: string; rule?: string; scenario?: string; mistake?: string; fix?: string; trigger?: string; steps?: readonly string[] },
): { title: string; body: string } {
  if (zone === 'preferences') return { title: entry?.scope ?? '', body: entry?.rule ?? '' }
  if (zone === 'pitfalls') {
    const mistake = entry?.mistake ?? ''
    const fix = entry?.fix ?? ''
    const body = mistake && fix ? `${mistake} ${fix}` : mistake || fix
    return { title: entry?.scenario ?? '', body }
  }
  if (zone === 'workflows') {
    return {
      title: entry?.trigger ?? '',
      body: Array.isArray(entry?.steps) ? entry.steps.join(' ') : '',
    }
  }
  return { title: '', body: '' }
}

export function collectWorkTopics(
  doc: ResidentDocumentInput,
  zones: readonly ResidentZone[] = DEFAULT_ZONES,
): string[] {
  if (!doc) return []
  const byKey = new Map<string, string>()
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

function extractTerms(text: string): Set<string> {
  const terms = new Set<string>()
  if (typeof text !== 'string' || !text.trim()) return terms
  const raw = text.normalize('NFKC')
  // Camel-case split only inserts ASCII spaces between [a-z0-9] and [A-Z], so CJK runs are unchanged.
  const camelSplit = raw.replace(CAMEL_BOUNDARY, '$1 $2').toLowerCase()
  ASCII_TOKEN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ASCII_TOKEN.exec(camelSplit)) !== null) {
    const token = match[0]
    if (token.length >= 2) terms.add(token)
    if (TOKEN_SEPARATOR.test(token)) {
      for (const part of token.split(TOKEN_SEPARATOR)) {
        if (part.length >= 2) terms.add(part)
      }
    }
  }
  CJK_RUN.lastIndex = 0
  while ((match = CJK_RUN.exec(camelSplit)) !== null) {
    const run = match[0]
    if (run.length === 1) continue
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2))
    }
  }
  return terms
}

function containsTopicName(queryNorm: string, topicNorm: string): boolean {
  if (!topicNorm || !queryNorm) return false
  if (!ASCII_TOPIC_NAME.test(topicNorm)) {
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

function compileTopicIndex(doc: ResidentDocumentInput, zones: readonly ResidentZone[]): CompiledTopicIndex {
  const topics = new Map<string, TopicBucket>()
  if (!doc) return { topics, df: null }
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
          const nameTerms = extractTerms(name)
          const allTerms = new Set(nameTerms)
          bucket = {
            key,
            name,
            nameTerms,
            titles: [],
            allTitleTerms: new Set(),
            bodyTerms: new Set(),
            allTerms,
          }
          topics.set(key, bucket)
        }
        bucket.titles.push({ text: title, terms: titleTerms })
        for (const term of titleTerms) {
          bucket.allTitleTerms.add(term)
          bucket.allTerms.add(term)
        }
        // Preserve per-entry insertion semantics: terms added to bodyTerms before a later title
        // introduces them stay in bodyTerms as well as allTitleTerms.
        for (const term of bodyTerms) {
          if (!bucket.nameTerms.has(term) && !bucket.allTitleTerms.has(term)) {
            bucket.bodyTerms.add(term)
          }
          bucket.allTerms.add(term)
        }
      }
    }
  }
  return { topics, df: null }
}

function getTopicDf(index: CompiledTopicIndex): Map<string, number> {
  if (index.df) return index.df
  const df = new Map<string, number>()
  for (const bucket of index.topics.values()) {
    for (const term of bucket.allTerms) df.set(term, (df.get(term) ?? 0) + 1)
  }
  index.df = df
  return df
}

function isExplicitFollowUp(normalized: string): boolean {
  if (!normalized) return false
  const clauses = normalized.split(CLAUSE_SPLIT)
  let count = 0
  for (const part of clauses) {
    const clause = part.trim()
    if (!clause) continue
    count++
    if (count > 3) return false
    if (!(
      ZH_ACK_CLAUSE.test(clause)
      || ZH_CONT_CLAUSE.test(clause)
      || ZH_ANAPHORIC_CLAUSE.test(clause)
      || EN_CONT_CLAUSE.test(clause)
      || EN_ANAPHORIC_CLAUSE.test(clause)
    )) return false
  }
  return count > 0
}

function isTopicSwitch(text: string): boolean {
  return TOPIC_SWITCH_CUE.test(text.normalize('NFKC'))
}

function scoreTopicBucket(
  bucket: TopicBucket,
  queryNorm: string,
  queryTerms: Set<string>,
  compactLen: number,
  df: Map<string, number>,
  topicCount: number,
): number {
  const exactName = containsTopicName(queryNorm, bucket.key)
  let nameHitCount = 0
  let titleHitCount = 0
  let hasDistinctTitleOrBodyHit = false
  let hasUniqueIdHit = false
  let hasUniqueNameOrTitleHit = false
  let hasNameIdHit = false
  let nameScore = 0
  let titleScore = 0
  let bodyScore = 0

  for (const term of queryTerms) {
    const inName = bucket.nameTerms.has(term)
    const inTitle = bucket.allTitleTerms.has(term)
    const inBody = bucket.bodyTerms.has(term)
    if (!inName && !inTitle && !inBody) continue
    const rawDf = df.get(term)
    const termIdf = Math.log(1 + (topicCount + 0.5) / ((rawDf ?? 1) + 0.5))
    const isUnique = (rawDf ?? 0) === 1
    if (inName) {
      nameHitCount++
      nameScore += 4 * termIdf
      if (isUnique) {
        hasUniqueNameOrTitleHit = true
        if (term.length >= 4 && ASCII_ALNUM.test(term)) hasUniqueIdHit = true
      }
      if (!hasNameIdHit && term.length >= 3 && ASCII_ALNUM.test(term)) hasNameIdHit = true
    }
    if (inTitle) {
      titleHitCount++
      titleScore += 2.5 * termIdf
      if (!inName) hasDistinctTitleOrBodyHit = true
      if (isUnique) {
        hasUniqueNameOrTitleHit = true
        if (term.length >= 4 && ASCII_ALNUM.test(term)) hasUniqueIdHit = true
      }
    }
    if (inBody) {
      bodyScore += termIdf
      if (!inName) hasDistinctTitleOrBodyHit = true
    }
  }

  let bestTitleHits = 0
  let bestTitleCoverage = 0
  if (titleHitCount >= 2) {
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
  }

  const qualified = exactName
    || nameHitCount >= 2
    || (nameHitCount >= 1 && (hasDistinctTitleOrBodyHit || hasNameIdHit))
    || (titleHitCount >= 2 && bestTitleCoverage >= 0.5)
    || hasUniqueIdHit
    || (queryTerms.size === 1 && compactLen <= 6 && hasUniqueNameOrTitleHit)
    || (topicCount > 0 && compactLen <= 3 && compactLen >= 2 && hasUniqueNameOrTitleHit)

  if (!qualified) return 0
  return (exactName ? 100 : 0) + nameScore + titleScore + bodyScore
}

function matchWithIndex(
  index: CompiledTopicIndex,
  queryNorm: string,
  queryTerms: Set<string>,
  compactLen: number,
  maxActive: number,
): string[] {
  const { topics } = index
  if (!topics.size) return []
  const df = getTopicDf(index)
  const ranked: { name: string; key: string; score: number }[] = []
  for (const bucket of topics.values()) {
    const score = scoreTopicBucket(bucket, queryNorm, queryTerms, compactLen, df, topics.size)
    if (score > 0) ranked.push({ name: bucket.name, key: bucket.key, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return ranked.slice(0, maxActive).map(item => item.name)
}

function resolveWithIndex(
  index: CompiledTopicIndex,
  text: unknown,
  previousTopics: readonly string[],
  maxActive: number,
  maxFollowUpChars: number,
  maxBridgeChars: number,
): string[] {
  const { topics } = index
  if (!topics.size) return []
  const validPrevious: TopicBucket[] = []
  const seenPrev = new Set<string>()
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
  const queryNorm = workTopicKey(text)
  const queryTerms = extractTerms(text)
  const compactLen = stripPunctFromNorm(queryNorm).length
  const direct = matchWithIndex(index, queryNorm, queryTerms, compactLen, maxActive)
  if (direct.length) return direct
  if (!validPrevious.length) return []
  if (isTopicSwitch(text)) return []

  if (compactLen <= maxBridgeChars) {
    const df = getTopicDf(index)
    const bridged = validPrevious.filter(bucket => {
      for (const term of queryTerms) {
        if (bucket.allTerms.has(term) && (df.get(term) ?? 0) === 1) return true
      }
      return false
    })
    if (bridged.length) return bridged.slice(0, maxActive).map(bucket => bucket.name)
  }
  if (compactLen > 0 && compactLen <= Math.max(maxFollowUpChars, maxBridgeChars) && isExplicitFollowUp(queryNorm)) {
    return validPrevious.slice(0, maxActive).map(bucket => bucket.name)
  }
  return []
}

export function matchWorkTopics(
  doc: ResidentDocumentInput,
  text: unknown,
  {
    maxActive = DEFAULT_MAX_TOPICS,
    zones = DEFAULT_ZONES,
  }: WorkTopicMatchOptions = {},
): string[] {
  if (typeof text !== 'string' || !text.trim()) return []
  const index = compileTopicIndex(doc, zones)
  if (!index.topics.size) return []
  const queryNorm = workTopicKey(text)
  return matchWithIndex(index, queryNorm, extractTerms(text), stripPunctFromNorm(queryNorm).length, maxActive)
}

export function resolveActiveWorkTopics(
  doc: ResidentDocumentInput,
  text: unknown,
  previousTopics: readonly string[] = [],
  {
    maxActive = DEFAULT_MAX_TOPICS,
    maxFollowUpChars = DEFAULT_FOLLOW_UP_CHARS,
    maxBridgeChars = DEFAULT_BRIDGE_CHARS,
    zones = DEFAULT_ZONES,
  }: WorkTopicResolveOptions = {},
): string[] {
  const index = compileTopicIndex(doc, zones)
  return resolveWithIndex(index, text, previousTopics, maxActive, maxFollowUpChars, maxBridgeChars)
}

export function resolveSessionWorkTopics(
  doc: ResidentDocumentInput,
  priorTexts: readonly string[] = [],
  currentTexts: readonly string[] = [],
  {
    maxActive = DEFAULT_MAX_TOPICS,
    maxFollowUpChars = DEFAULT_FOLLOW_UP_CHARS,
    maxBridgeChars = DEFAULT_BRIDGE_CHARS,
    zones = DEFAULT_ZONES,
  }: WorkTopicResolveOptions = {},
): string[] {
  const index = compileTopicIndex(doc, zones)
  if (!index.topics.size) return []
  let active: string[] = []
  for (const text of priorTexts) {
    active = resolveWithIndex(index, text, active, maxActive, maxFollowUpChars, maxBridgeChars)
  }
  for (const text of currentTexts) {
    active = resolveWithIndex(index, text, active, maxActive, maxFollowUpChars, maxBridgeChars)
  }
  return active
}

export function matchesActiveWorkTopics(
  entryWorkTopics: readonly string[] | undefined | null,
  activeTopicKeys: ReadonlySet<string> | null | undefined,
): boolean {
  // Legacy entries (undefined) and general entries ([]) always stay active until organized.
  if (!Array.isArray(entryWorkTopics) || entryWorkTopics.length === 0) return true
  if (!activeTopicKeys || activeTopicKeys.size === 0) return false
  for (const topic of entryWorkTopics) {
    if (activeTopicKeys.has(workTopicKey(topic))) return true
  }
  return false
}
