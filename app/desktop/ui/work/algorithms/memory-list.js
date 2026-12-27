import { sidebarFilter } from './sidebar.js'

function sourceOf(item) {
  if (item.sourceRole === 'user') return 'user'
  if (item.sourceRole !== 'assistant') return 'unknown'
  if (item.confirmation) return 'confirmed'
  return item.kind === 'result' ? 'result' : 'assistant'
}

// Keep the same reference number when switching between search results and sources.
export function memoryView(items, { project, thread, source, query }, page, pageSize) {
  const reference = /^#(\d+)$/.exec(query.trim())
  const match = sidebarFilter(query)
  const projects = new Map(), threads = new Map()
  const totals = { all: 0, user: 0, confirmed: 0, result: 0 }
  if (source === 'assistant' || source === 'unknown') totals[source] = 0
  const rows = []
  items.forEach((item, index) => {
    projects.set(item.projectId, item.project)
    if (project && item.projectId !== project) return
    threads.set(item.threadId, item.thread)
    if (thread && item.threadId !== thread) return
    const number = index + 1
    if (reference ? number !== Number(reference[1]) : !match([item.topic, item.action, item.body, item.person,
      item.place, item.date, item.confirmation, item.project, item.thread, item.id])) return
    const key = sourceOf(item)
    totals.all++
    totals[key] = (totals[key] || 0) + 1
    if (source === 'all' || key === source) rows.push({ item, number, source: key })
  })
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.min(page, pages - 1)
  const start = current * pageSize
  return { projects, threads, totals, total: rows.length, pages, current, rows: rows.slice(start, start + pageSize) }
}
