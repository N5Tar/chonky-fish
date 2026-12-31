import type { EpisodeKind, EpisodeSourceRole, MemoryZone } from '../../../../../core/modules/memory/types.ts'
import { sidebarFilter } from './sidebar.ts'

export type { MemoryZone }
export type MemorySourceFilter = 'all' | 'user' | 'confirmed' | 'result' | 'assistant' | 'unknown'
export type MemorySourceKey = Exclude<MemorySourceFilter, 'all'>
export type MemoryZoneFilter = 'all' | MemoryZone

export interface MemoryEvidenceView {
  readonly quote?: string
  readonly role?: EpisodeSourceRole | string
}

export interface MemoryListItem {
  readonly id?: string
  readonly zone?: MemoryZone | string
  readonly topic?: string
  readonly action?: string
  readonly body?: string
  readonly mistake?: string
  readonly fix?: string
  readonly steps?: readonly string[]
  readonly evidence?: readonly MemoryEvidenceView[]
  readonly revision?: number
  readonly updatedAt?: string
  readonly workTopics?: unknown
  readonly person?: string
  readonly place?: string
  readonly date?: string | null
  readonly confirmation?: string
  readonly projectId?: string
  readonly project?: string
  readonly threadId?: string
  readonly thread?: string
  readonly sourceRole?: EpisodeSourceRole | string
  readonly kind?: EpisodeKind | string
}

export interface WorkTopicInfo {
  readonly scope: 'general' | 'unassigned' | 'topics'
  readonly topics: readonly string[]
  readonly invalid: boolean
}

export interface MemoryListFilters {
  readonly project?: string
  readonly thread?: string
  readonly source?: string
  readonly query?: string
  readonly zone?: string
  readonly workTopic?: string
}

export interface MemoryScopeTerms {
  readonly general?: readonly string[]
  readonly residentUnassigned?: readonly string[]
  readonly episodeUnassigned?: readonly string[]
}

export interface MemoryViewOptions {
  readonly locale?: string
  readonly quickTopicLimit?: number
  readonly scopeTerms?: MemoryScopeTerms | unknown
}

export interface MemoryViewRow {
  readonly item: MemoryListItem
  readonly number: number
  readonly source: MemorySourceKey
  readonly zone: MemoryZone
  readonly workTopic: WorkTopicInfo
}

export interface MemorySourceTotals {
  all: number
  user: number
  confirmed: number
  result: number
  assistant?: number
  unknown?: number
}

export interface MemoryWorkTopicSummary {
  readonly all: number
  readonly general: number
  readonly scoped: number
  readonly unassigned: number
  readonly topics: Map<string, number>
  readonly quickTopics: [string, number][]
  readonly hiddenTopicCount: number
  readonly activeMissingTopic: string | null
}

export interface MemoryViewResult {
  readonly projects: Map<string, string | undefined>
  readonly threads: Map<string, string | undefined>
  readonly zones: Record<MemoryZoneFilter, number>
  readonly totals: MemorySourceTotals
  readonly workTopics: MemoryWorkTopicSummary
  readonly total: number
  readonly pages: number
  readonly current: number
  readonly rows: MemoryViewRow[]
}

export const MEMORY_ZONES: readonly MemoryZone[] = ['preferences', 'pitfalls', 'workflows', 'episodes']
const MEMORY_ZONE_SET: ReadonlySet<string> = new Set(MEMORY_ZONES)
export const WORK_TOPIC_FILTER_PREFIX = 'topic:'
const DEFAULT_QUICK_TOPIC_LIMIT = 6
const COLLATOR_CACHE = new Map<string, Intl.Collator>()

function getCollator(locale: string | undefined): Intl.Collator {
  const key = locale ?? ''
  let collator = COLLATOR_CACHE.get(key)
  if (!collator) {
    if (COLLATOR_CACHE.size >= 16) COLLATOR_CACHE.clear()
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
    COLLATOR_CACHE.set(key, collator)
  }
  return collator
}

export function zoneOf(item: Pick<MemoryListItem, 'zone'> | null | undefined): MemoryZone {
  const zone = item?.zone
  return typeof zone === 'string' && MEMORY_ZONE_SET.has(zone) ? zone as MemoryZone : 'episodes'
}

export function workTopicKey(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

function workTopicDisplay(value: string): string {
  return value.trim().normalize('NFKC')
}

export function workTopicFilterValue(name: unknown): string {
  const key = typeof name === 'string' ? workTopicKey(name) : ''
  return key ? WORK_TOPIC_FILTER_PREFIX + key : 'all'
}

export function normalizeWorkTopicFilter(value: unknown): string {
  if (value === 'general' || value === 'unassigned') return value
  if (typeof value === 'string' && value.startsWith(WORK_TOPIC_FILTER_PREFIX)) {
    return workTopicFilterValue(value.slice(WORK_TOPIC_FILTER_PREFIX.length))
  }
  return 'all'
}

export function workTopicInfoOf(item: Pick<MemoryListItem, 'workTopics'> | null | undefined): WorkTopicInfo {
  const raw = item?.workTopics
  if (!Array.isArray(raw)) {
    return { scope: 'unassigned', topics: [], invalid: raw !== undefined && raw !== null }
  }
  if (raw.length === 0) {
    return { scope: 'general', topics: [], invalid: false }
  }
  const topics: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      invalid = true
      continue
    }
    const display = workTopicDisplay(entry)
    const key = workTopicKey(display)
    if (!key) {
      invalid = true
      continue
    }
    if (!seen.has(key)) {
      seen.add(key)
      topics.push(display)
    }
  }
  if (!topics.length) {
    return { scope: 'unassigned', topics: [], invalid: true }
  }
  return { scope: 'topics', topics, invalid }
}

function matchesWorkTopic(info: WorkTopicInfo, filter: string): boolean {
  if (filter === 'all') return true
  if (filter === 'general') return info.scope === 'general'
  if (filter === 'unassigned') return info.scope === 'unassigned'
  const target = filter.slice(WORK_TOPIC_FILTER_PREFIX.length)
  return info.topics.some(name => workTopicKey(name) === target)
}

function toTermList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()) : []
}

function sourceOf(item: MemoryListItem, zone: MemoryZone): MemorySourceKey {
  if (item.sourceRole === 'user') return 'user'
  if (item.sourceRole === 'assistant') {
    if (item.confirmation) return 'confirmed'
    return item.kind === 'result' ? 'result' : 'assistant'
  }
  if (zone !== 'episodes') {
    const evidence = Array.isArray(item.evidence) ? item.evidence : []
    if (evidence.some(entry => entry && (!entry.role || entry.role === 'user'))) return 'user'
    if (evidence.some(entry => entry?.role === 'assistant')) return 'assistant'
  }
  return 'unknown'
}

interface TopicBucket {
  readonly key: string
  readonly name: string
  count: number
}

function summarizeWorkTopics(
  rawTopics: Map<string, TopicBucket>,
  counts: { readonly all: number; readonly general: number; readonly scoped: number; readonly unassigned: number },
  activeWorkTopic: string,
  rawActiveTopic: string,
  allTopicLabels: Map<string, string>,
  options: MemoryViewOptions,
): MemoryWorkTopicSummary {
  const quickLimit = typeof options.quickTopicLimit === 'number' && Number.isInteger(options.quickTopicLimit) && options.quickTopicLimit >= 0
    ? options.quickTopicLimit
    : DEFAULT_QUICK_TOPIC_LIMIT
  const locale = typeof options.locale === 'string' && options.locale ? options.locale : undefined
  const collator = getCollator(locale)
  const sortedEntries = [...rawTopics.values()].sort((a, b) =>
    b.count - a.count || collator.compare(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const topics = new Map(sortedEntries.map(entry => [entry.name, entry.count]))
  const activeTopicKey = activeWorkTopic.startsWith(WORK_TOPIC_FILTER_PREFIX)
    ? activeWorkTopic.slice(WORK_TOPIC_FILTER_PREFIX.length)
    : null
  const quickEntries = sortedEntries.slice(0, quickLimit)
  const quickTopics: [string, number][] = quickEntries.map(entry => [entry.name, entry.count])
  let shownFromSorted = quickEntries.length
  let activeMissingTopic: string | null = null
  if (activeTopicKey != null && !quickEntries.some(entry => entry.key === activeTopicKey)) {
    const active = rawTopics.get(activeTopicKey)
    if (active) {
      quickTopics.push([active.name, active.count])
      shownFromSorted++
    } else {
      activeMissingTopic = allTopicLabels.get(activeTopicKey) || workTopicDisplay(rawActiveTopic || activeTopicKey)
      quickTopics.push([activeMissingTopic, 0])
    }
  }
  return {
    all: counts.all,
    general: counts.general,
    scoped: counts.scoped,
    unassigned: counts.unassigned,
    topics,
    quickTopics,
    hiddenTopicCount: Math.max(0, sortedEntries.length - shownFromSorted),
    activeMissingTopic,
  }
}

// Keep the same reference number when switching between search results, zones, scopes and sources.
// Multi-topic items count once in unique totals (all / scoped / zones / totals) and once per canonical topic.
export function memoryView(
  items: readonly MemoryListItem[],
  filters: MemoryListFilters = {},
  page = 0,
  pageSize = 20,
  options: MemoryViewOptions = {},
): MemoryViewResult {
  const { project = '', thread = '', source = 'all', query = '', zone = 'all', workTopic = 'all' } = filters
  const activeZone: MemoryZoneFilter = MEMORY_ZONE_SET.has(zone) ? zone as MemoryZone : 'all'
  const rawActiveTopic = typeof workTopic === 'string' && workTopic.startsWith(WORK_TOPIC_FILTER_PREFIX)
    ? workTopic.slice(WORK_TOPIC_FILTER_PREFIX.length)
    : ''
  const activeWorkTopic = normalizeWorkTopicFilter(workTopic)
  const scopeTerms = options.scopeTerms && typeof options.scopeTerms === 'object' ? options.scopeTerms as MemoryScopeTerms : {}
  const generalTerms = toTermList(scopeTerms.general)
  const residentUnassignedTerms = toTermList(scopeTerms.residentUnassigned)
  const episodeUnassignedTerms = toTermList(scopeTerms.episodeUnassigned)
  const reference = /^#(\d+)$/.exec(String(query || '').trim())
  const match = sidebarFilter(String(query || ''))
  const allTopicLabels = new Map<string, string>()
  const itemWorkTopics: WorkTopicInfo[] = items.map(item => {
    const info = workTopicInfoOf(item)
    if (info.scope === 'topics') {
      let changed = false
      const canonicalTopics = info.topics.map(name => {
        const key = workTopicKey(name)
        let canonical = allTopicLabels.get(key)
        if (canonical === undefined) {
          canonical = name
          allTopicLabels.set(key, canonical)
        } else if (canonical !== name) {
          changed = true
        }
        return canonical
      })
      return changed ? { ...info, topics: canonicalTopics } : info
    }
    return info
  })
  const projects = new Map<string, string | undefined>()
  const threads = new Map<string, string | undefined>()
  const rawTopics = new Map<string, TopicBucket>()
  const zones: Record<MemoryZoneFilter, number> = { all: 0, preferences: 0, pitfalls: 0, workflows: 0, episodes: 0 }
  const workTopicCounts = { all: 0, general: 0, scoped: 0, unassigned: 0 }
  const totals: MemorySourceTotals = { all: 0, user: 0, confirmed: 0, result: 0 }
  if (source === 'assistant' || source === 'unknown') totals[source] = 0
  const rows: MemoryViewRow[] = []
  items.forEach((item, index) => {
    if (item.projectId != null) projects.set(item.projectId, item.project)
    if (project && item.projectId !== project) return
    if (item.threadId) threads.set(item.threadId, item.thread)
    if (thread && item.threadId !== thread) return
    const number = index + 1
    const itemZone = zoneOf(item)
    const itemWorkTopic = itemWorkTopics[index]
    const steps = Array.isArray(item.steps) ? item.steps : []
    const quotes = Array.isArray(item.evidence) ? item.evidence.map(entry => entry?.quote) : []
    const extraScopeTerms = itemWorkTopic.scope === 'topics'
      ? itemWorkTopic.topics
      : itemWorkTopic.scope === 'general'
        ? generalTerms
        : itemZone === 'episodes'
          ? episodeUnassignedTerms
          : residentUnassignedTerms
    if (reference ? number !== Number(reference[1]) : !match([
      item.topic, item.action, item.body, item.mistake, item.fix,
      ...steps, ...quotes, ...extraScopeTerms,
      item.person, item.place, item.date, item.confirmation, item.project, item.thread, item.id,
    ])) return
    const matchesTopic = matchesWorkTopic(itemWorkTopic, activeWorkTopic)
    if (matchesTopic) {
      zones.all++
      zones[itemZone]++
    }
    if (activeZone !== 'all' && itemZone !== activeZone) return
    workTopicCounts.all++
    if (itemWorkTopic.scope === 'general') workTopicCounts.general++
    else if (itemWorkTopic.scope === 'unassigned') workTopicCounts.unassigned++
    else {
      workTopicCounts.scoped++
      for (const name of itemWorkTopic.topics) {
        const key = workTopicKey(name)
        const bucket = rawTopics.get(key)
        if (bucket) bucket.count++
        else rawTopics.set(key, { key, name, count: 1 })
      }
    }
    if (!matchesTopic) return
    const key = sourceOf(item, itemZone)
    totals.all++
    totals[key] = (totals[key] || 0) + 1
    if (source === 'all' || key === source) {
      rows.push({ item, number, source: key, zone: itemZone, workTopic: itemWorkTopic })
    }
  })
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.min(page, pages - 1)
  const start = current * pageSize
  return {
    projects,
    threads,
    zones,
    totals,
    workTopics: summarizeWorkTopics(rawTopics, workTopicCounts, activeWorkTopic, rawActiveTopic, allTopicLabels, options),
    total: rows.length,
    pages,
    current,
    rows: rows.slice(start, start + pageSize),
  }
}
