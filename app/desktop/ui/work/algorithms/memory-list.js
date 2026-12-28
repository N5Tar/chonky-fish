import { sidebarFilter } from './sidebar.js'

export const MEMORY_ZONES = ['preferences', 'pitfalls', 'workflows', 'episodes']

export function zoneOf(item) {
  return MEMORY_ZONES.includes(item?.zone) ? item.zone : 'episodes'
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

// Keep the same reference number when switching between search results, zones and sources.
export function memoryView(items, filters = {}, page = 0, pageSize = 20) {
  const { project = '', thread = '', source = 'all', query = '', zone = 'all' } = filters
  const activeZone = MEMORY_ZONES.includes(zone) ? zone : 'all'
  const reference = /^#(\d+)$/.exec(String(query || '').trim())
  const match = sidebarFilter(String(query || ''))
  const projects = new Map(), threads = new Map()
  const zones = { all: 0, preferences: 0, pitfalls: 0, workflows: 0, episodes: 0 }
  const totals = { all: 0, user: 0, confirmed: 0, result: 0 }
  if (source === 'assistant' || source === 'unknown') totals[source] = 0
  const rows = []
  items.forEach((item, index) => {
    if (item.projectId != null) projects.set(item.projectId, item.project)
    if (project && item.projectId !== project) return
    if (item.threadId) threads.set(item.threadId, item.thread)
    if (thread && item.threadId !== thread) return
    const number = index + 1
    const steps = Array.isArray(item.steps) ? item.steps : []
    const quotes = Array.isArray(item.evidence) ? item.evidence.map(entry => entry?.quote) : []
    if (reference ? number !== Number(reference[1]) : !match([
      item.topic, item.action, item.body, item.mistake, item.fix,
      ...steps, ...quotes,
      item.person, item.place, item.date, item.confirmation, item.project, item.thread, item.id,
    ])) return
    const itemZone = zoneOf(item)
    zones.all++
    zones[itemZone]++
    if (activeZone !== 'all' && itemZone !== activeZone) return
    const key = sourceOf(item, itemZone)
    totals.all++
    totals[key] = (totals[key] || 0) + 1
    if (source === 'all' || key === source) rows.push({ item, number, source: key, zone: itemZone })
  })
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.min(page, pages - 1)
  const start = current * pageSize
  return { projects, threads, zones, totals, total: rows.length, pages, current, rows: rows.slice(start, start + pageSize) }
}
