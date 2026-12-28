import { sidebarFilter } from './sidebar.js'

export const MEMORY_ZONES = ['preferences', 'pitfalls', 'workflows', 'episodes']
export const WORK_TOPIC_FILTER_PREFIX = 'topic:'
export const WORK_TOPIC_SCOPES = ['all', 'general', 'unassigned']
const DEFAULT_QUICK_TOPIC_LIMIT = 6

export function zoneOf(item) {
  return MEMORY_ZONES.includes(item?.zone) ? item.zone : 'episodes'
}

export function workTopicKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

function workTopicDisplay(value) {
  return value.trim().normalize('NFKC')
}

export function workTopicFilterValue(name) {
  const key = typeof name === 'string' ? workTopicKey(name) : ''
  return key ? WORK_TOPIC_FILTER_PREFIX + key : 'all'
}

export function normalizeWorkTopicFilter(value) {
  if (value === 'general' || value === 'unassigned') return value
  if (typeof value === 'string' && value.startsWith(WORK_TOPIC_FILTER_PREFIX)) {
    return workTopicFilterValue(value.slice(WORK_TOPIC_FILTER_PREFIX.length))
  }
  return 'all'
}

export function workTopicInfoOf(item) {
  const raw = item?.workTopics
  if (!Array.isArray(raw)) {
    return { scope: 'unassigned', topics: [], invalid: raw !== undefined && raw !== null }
  }
  if (raw.length === 0) {
    return { scope: 'general', topics: [], invalid: false }
  }
  const topics = []
  const seen = new Set()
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

function matchesWorkTopic(info, filter) {
  if (filter === 'all') return true
  if (filter === 'general') return info.scope === 'general'
  if (filter === 'unassigned') return info.scope === 'unassigned'
  const target = filter.slice(WORK_TOPIC_FILTER_PREFIX.length)
  return info.topics.some(name => workTopicKey(name) === target)
}

function toTermList(value) {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string' && entry.trim()) : []
}

function sourceOf(item, zone) {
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

function summarizeWorkTopics(rawTopics, counts, activeWorkTopic, rawActiveTopic, allTopicLabels, options) {
  const quickLimit = Number.isInteger(options.quickTopicLimit) && options.quickTopicLimit >= 0
    ? options.quickTopicLimit
    : DEFAULT_QUICK_TOPIC_LIMIT
  const locale = typeof options.locale === 'string' && options.locale ? options.locale : undefined
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  const sortedEntries = [...rawTopics.values()].sort((a, b) =>
    b.count - a.count || collator.compare(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const topics = new Map(sortedEntries.map(entry => [entry.name, entry.count]))
  const activeTopicKey = activeWorkTopic.startsWith(WORK_TOPIC_FILTER_PREFIX)
    ? activeWorkTopic.slice(WORK_TOPIC_FILTER_PREFIX.length)
    : null
  const quickEntries = sortedEntries.slice(0, quickLimit)
  const quickTopics = quickEntries.map(entry => [entry.name, entry.count])
  let shownFromSorted = quickEntries.length
  let activeMissingTopic = null
  if (activeTopicKey != null && !quickEntries.some(entry => entry.key === activeTopicKey)) {
    if (rawTopics.has(activeTopicKey)) {
      const active = rawTopics.get(activeTopicKey)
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
export function memoryView(items, filters = {}, page = 0, pageSize = 20, options = {}) {
  const { project = '', thread = '', source = 'all', query = '', zone = 'all', workTopic = 'all' } = filters
  const activeZone = MEMORY_ZONES.includes(zone) ? zone : 'all'
  const rawActiveTopic = typeof workTopic === 'string' && workTopic.startsWith(WORK_TOPIC_FILTER_PREFIX)
    ? workTopic.slice(WORK_TOPIC_FILTER_PREFIX.length)
    : ''
  const activeWorkTopic = normalizeWorkTopicFilter(workTopic)
  const scopeTerms = options.scopeTerms && typeof options.scopeTerms === 'object' ? options.scopeTerms : {}
  const generalTerms = toTermList(scopeTerms.general)
  const residentUnassignedTerms = toTermList(scopeTerms.residentUnassigned)
  const episodeUnassignedTerms = toTermList(scopeTerms.episodeUnassigned)
  const reference = /^#(\d+)$/.exec(String(query || '').trim())
  const match = sidebarFilter(String(query || ''))
  const allTopicLabels = new Map()
  const itemWorkTopics = items.map(item => {
    const info = workTopicInfoOf(item)
    if (info.scope === 'topics') {
      const canonicalTopics = info.topics.map(name => {
        const key = workTopicKey(name)
        if (!allTopicLabels.has(key)) allTopicLabels.set(key, name)
        return allTopicLabels.get(key)
      })
      return { ...info, topics: canonicalTopics }
    }
    return info
  })
  const projects = new Map(), threads = new Map(), rawTopics = new Map()
  const zones = { all: 0, preferences: 0, pitfalls: 0, workflows: 0, episodes: 0 }
  const workTopicCounts = { all: 0, general: 0, scoped: 0, unassigned: 0 }
  const totals = { all: 0, user: 0, confirmed: 0, result: 0 }
  if (source === 'assistant' || source === 'unknown') totals[source] = 0
  const rows = []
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
