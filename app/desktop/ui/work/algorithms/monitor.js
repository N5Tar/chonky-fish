export function monitorView(data, skills, search, key, direction) {
  const source = skills ? data.skills : data.tools
  const query = search.trim().toLowerCase()
  const rows = source.filter(row => row.name.toLowerCase().includes(query))
  rows.sort((a, b) => {
    if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null)
    return direction * (a[key] - b[key]) || a.name.localeCompare(b.name)
  })
  const max = source.reduce((n, row) => Math.max(n, row.count), 1)
  const count = items => items.reduce((n, row) => n + row.count, 0)
  return {
    calls: count(data.tools), uses: count(data.skills),
    time: data.tools.some(row => row.timed) ? data.tools.reduce((n, row) => n + row.total, 0) : null,
    rows: rows.map(row => ({ ...row, width: 100 * row.count / max + '%' })),
  }
}

export function formatDuration(ms, min, sec) {
  if (ms == null) return '—'
  if (ms >= 60000) return Math.floor(ms / 60000) + ' ' + min + ' ' + Math.floor(ms % 60000 / 1000) + ' ' + sec
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'
}

export function formatChars(value, unit = '', locale) {
  if (value == null || !Number.isFinite(value)) return '—'
  const formatted = Math.round(value).toLocaleString(locale || 'en-US')
  return unit ? `${formatted} ${unit}` : formatted
}

function shortProjectId(projectId) {
  const raw = String(projectId ?? '').trim()
  if (!raw) return '—'
  return raw.length <= 12 ? raw : raw.slice(0, 8) + '…'
}

function resolveProjectName(projectsMap, projectId) {
  if (projectId == null || projectId === '') return '—'
  let hit
  if (projectsMap instanceof Map) {
    hit = projectsMap.get(projectId)
  } else if (Array.isArray(projectsMap)) {
    hit = projectsMap.find(item => item?.id === projectId || item?.projectId === projectId)
  } else if (projectsMap && typeof projectsMap === 'object') {
    hit = projectsMap[projectId]
  }
  const name = typeof hit === 'string' ? hit : hit?.name
  return name && String(name).trim() ? String(name).trim() : shortProjectId(projectId)
}

const CONTEXT_SORT_KEYS = new Set(['count', 'totalChars', 'averageChars', 'maxChars'])

export function contextMonitorView(data, projectsMap, search = '', key = 'totalChars', direction = -1) {
  const ctx = data && typeof data === 'object' && 'context' in data ? (data.context || {}) : (data || {})
  const defaultBudget = Number(ctx.budgetChars) > 0 ? Number(ctx.budgetChars) : 4000
  const query = String(search || '').trim().toLowerCase()
  const rawProjects = Array.isArray(ctx.projects) ? ctx.projects : []
  const totalResidentChars = rawProjects.reduce((sum, item) => sum + (Number(item?.residentChars) || 0), 0)

  const projects = rawProjects
    .map(item => {
      const residentChars = Number(item?.residentChars) || 0
      const budgetChars = Number(item?.budgetChars) > 0 ? Number(item.budgetChars) : defaultBudget
      const ratio = budgetChars > 0 ? Math.min(100, Math.round(100 * residentChars / budgetChars)) : 0
      const truncated = Boolean(item?.truncated)
      const overBudget = truncated || (budgetChars > 0 && residentChars > budgetChars)
      const name = resolveProjectName(projectsMap, item?.projectId)
      return {
        projectId: item?.projectId ?? '',
        name,
        residentChars,
        budgetChars,
        ratio,
        truncated,
        overBudget,
        zones: {
          preferences: {
            count: Number(item?.zones?.preferences?.count) || 0,
            chars: Number(item?.zones?.preferences?.chars) || 0,
          },
          pitfalls: {
            count: Number(item?.zones?.pitfalls?.count) || 0,
            chars: Number(item?.zones?.pitfalls?.chars) || 0,
          },
          workflows: {
            count: Number(item?.zones?.workflows?.count) || 0,
            chars: Number(item?.zones?.workflows?.chars) || 0,
          },
          episodes: {
            count: Number(item?.zones?.episodes?.count) || 0,
          },
        },
        turns: Number(item?.turns) || 0,
        injectedResidentChars: Number(item?.injectedResidentChars) || 0,
      }
    })
    .filter(item => !query || item.name.toLowerCase().includes(query) || String(item.projectId).toLowerCase().includes(query))
    .sort((a, b) => (b.residentChars - a.residentChars) || a.name.localeCompare(b.name))

  const rawBlocks = Array.isArray(ctx.blocks) ? ctx.blocks : []
  const sortKey = CONTEXT_SORT_KEYS.has(key) ? key : 'totalChars'
  const maxTotalChars = rawBlocks.reduce((n, row) => Math.max(n, Number(row?.totalChars) || 0), 1)
  const blocks = rawBlocks
    .map(row => ({
      name: String(row?.name ?? ''),
      ...(row?.label ? { label: String(row.label) } : {}),
      count: Number(row?.count) || 0,
      totalChars: Number(row?.totalChars) || 0,
      averageChars: typeof row?.averageChars === 'number' && Number.isFinite(row.averageChars) ? row.averageChars : null,
      maxChars: Number(row?.maxChars) || 0,
    }))
    .filter(row => !query || row.name.toLowerCase().includes(query) || (row.label && row.label.toLowerCase().includes(query)))
    .sort((a, b) => {
      if (a[sortKey] == null || b[sortKey] == null) return Number(a[sortKey] == null) - Number(b[sortKey] == null)
      return direction * (a[sortKey] - b[sortKey]) || a.name.localeCompare(b.name)
    })
    .map(row => ({
      ...row,
      width: (100 * row.totalChars / maxTotalChars) + '%',
    }))

  return {
    budgetChars: defaultBudget,
    turns: Number(ctx.turns) || 0,
    injectedTurns: Number(ctx.injectedTurns) || 0,
    totalResidentChars,
    totalInjectedChars: Number(ctx.totalInjectedChars) || 0,
    averageInjectedChars: typeof ctx.averageInjectedChars === 'number' && Number.isFinite(ctx.averageInjectedChars)
      ? ctx.averageInjectedChars : null,
    maxInjectedChars: Number(ctx.maxInjectedChars) || 0,
    projects,
    blocks,
  }
}
