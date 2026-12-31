import type {
  CallMonitorCallsData,
  CallMonitorContextBlock,
  CallMonitorContextData,
  CallMonitorProjectContext,
  CallMonitorSkill,
  CallMonitorTool,
  CallMonitorZones,
} from '../../../work/call-monitor-types.ts'

export type MonitorSortDirection = 1 | -1
export type MonitorToolSortKey = 'count' | 'total' | 'average'
export type MonitorSkillSortKey = 'count'
export type ContextMonitorSortKey = 'count' | 'totalChars' | 'averageChars' | 'maxChars'

export type MonitorToolRow = CallMonitorTool & { readonly width: string }
export type MonitorSkillRow = CallMonitorSkill & { readonly width: string }
export type MonitorView<Row> = {
  readonly calls: number
  readonly uses: number
  readonly time: number | null
  readonly rows: Row[]
}

export type ProjectNameEntry =
  | string
  | { readonly id?: string; readonly projectId?: string; readonly name?: string | null }
  | null
  | undefined

export type ProjectNameMap =
  | ReadonlyMap<string, ProjectNameEntry>
  | readonly ProjectNameEntry[]
  | Readonly<Record<string, ProjectNameEntry>>
  | null
  | undefined

type NullablePartial<T> = { readonly [K in keyof T]?: T[K] | null }
type PartialZones = { readonly [K in keyof CallMonitorZones]?: NullablePartial<CallMonitorZones[K]> | null }

export type ContextMonitorBlockInput = Omit<NullablePartial<CallMonitorContextBlock>, 'name'> & {
  readonly name?: string | null
  readonly label?: string | null
}
export type ContextMonitorProjectInput = Omit<NullablePartial<CallMonitorProjectContext>, 'zones'> & {
  readonly zones?: PartialZones | null
}
export type ContextMonitorContextInput = Omit<NullablePartial<CallMonitorContextData>, 'blocks' | 'projects'> & {
  readonly blocks?: readonly (ContextMonitorBlockInput | null | undefined)[] | null
  readonly projects?: readonly (ContextMonitorProjectInput | null | undefined)[] | null
}
export type ContextMonitorInput =
  | (ContextMonitorContextInput & { readonly context?: ContextMonitorContextInput | null })
  | null
  | undefined

export type ContextMonitorBlockRow = Omit<CallMonitorContextBlock, 'name'> & {
  readonly name: string
  readonly label?: string
  readonly width: string
}
export type ContextMonitorProjectRow = CallMonitorProjectContext & {
  readonly name: string
  readonly ratio: number
  readonly overBudget: boolean
}

const TOOL_SORT_KEYS: ReadonlySet<MonitorToolSortKey> = new Set(['count', 'total', 'average'])
const CONTEXT_SORT_KEYS: ReadonlySet<ContextMonitorSortKey> = new Set(['count', 'totalChars', 'averageChars', 'maxChars'])

function compareBy<
  Key extends string,
  Row extends { readonly name: string } & { readonly [K in Key]: number | null | undefined },
>(a: Row, b: Row, key: Key, direction: MonitorSortDirection): number {
  const av = a[key]
  const bv = b[key]
  if (av == null || bv == null) return Number(av == null) - Number(bv == null)
  return direction * (av - bv) || a.name.localeCompare(b.name)
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function monitorView(
  data: CallMonitorCallsData,
  skills: true,
  search: string,
  key: MonitorSkillSortKey,
  direction: MonitorSortDirection,
): MonitorView<MonitorSkillRow>
export function monitorView(
  data: CallMonitorCallsData,
  skills: false,
  search: string,
  key: MonitorToolSortKey,
  direction: MonitorSortDirection,
): MonitorView<MonitorToolRow>
export function monitorView(
  data: CallMonitorCallsData,
  skills: boolean,
  search: string,
  key: MonitorToolSortKey & MonitorSkillSortKey,
  direction: MonitorSortDirection,
): MonitorView<MonitorToolRow> | MonitorView<MonitorSkillRow>
export function monitorView(
  data: CallMonitorCallsData,
  skills: boolean,
  search: string,
  key: MonitorToolSortKey | MonitorSkillSortKey,
  direction: MonitorSortDirection,
): MonitorView<MonitorToolRow> | MonitorView<MonitorSkillRow> {
  const query = search.trim().toLowerCase()
  const count = (items: readonly { readonly count: number }[]) => items.reduce((n, row) => n + row.count, 0)
  const calls = count(data.tools)
  const uses = count(data.skills)
  const time = data.tools.some(row => row.timed)
    ? data.tools.reduce((n, row) => n + (row.total === null ? 0 : row.total), 0)
    : null
  if (skills) {
    const max = data.skills.reduce((n, row) => Math.max(n, row.count), 1)
    const rows = data.skills.filter(row => row.name.toLowerCase().includes(query))
    if (key === 'count') rows.sort((a, b) => compareBy(a, b, key, direction))
    return { calls, uses, time, rows: rows.map(row => ({ ...row, width: 100 * row.count / max + '%' })) }
  }
  const max = data.tools.reduce((n, row) => Math.max(n, row.count), 1)
  const rows = data.tools.filter(row => row.name.toLowerCase().includes(query))
  if (TOOL_SORT_KEYS.has(key)) rows.sort((a, b) => compareBy(a, b, key, direction))
  return { calls, uses, time, rows: rows.map(row => ({ ...row, width: 100 * row.count / max + '%' })) }
}

export function formatDuration(ms: number | null | undefined, min?: string, sec?: string): string {
  if (ms == null) return '—'
  if (ms >= 60000) return Math.floor(ms / 60000) + ' ' + min + ' ' + Math.floor(ms % 60000 / 1000) + ' ' + sec
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'
}

export function formatChars(value: number | null | undefined, unit = '', locale?: string): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const formatted = Math.round(value).toLocaleString(locale || 'en-US')
  return unit ? `${formatted} ${unit}` : formatted
}

function shortProjectId(projectId: string | null | undefined): string {
  const raw = String(projectId ?? '').trim()
  if (!raw) return '—'
  return raw.length <= 12 ? raw : raw.slice(0, 8) + '…'
}

function isProjectMap(value: ProjectNameMap): value is ReadonlyMap<string, ProjectNameEntry> {
  return value instanceof Map
}

function isProjectArray(value: ProjectNameMap): value is readonly ProjectNameEntry[] {
  return Array.isArray(value)
}

function resolveProjectName(projectsMap: ProjectNameMap, projectId: string | null | undefined): string {
  if (projectId == null || projectId === '') return '—'
  let hit: ProjectNameEntry
  if (isProjectMap(projectsMap)) {
    hit = projectsMap.get(projectId)
  } else if (isProjectArray(projectsMap)) {
    hit = projectsMap.find(item => item != null && typeof item === 'object' && (item.id === projectId || item.projectId === projectId))
  } else if (projectsMap && typeof projectsMap === 'object') {
    hit = projectsMap[projectId]
  }
  const name = typeof hit === 'string' ? hit : hit?.name
  return name && String(name).trim() ? String(name).trim() : shortProjectId(projectId)
}

export function contextMonitorView(
  data: ContextMonitorInput,
  projectsMap: ProjectNameMap,
  search = '',
  key: ContextMonitorSortKey = 'totalChars',
  direction: MonitorSortDirection = -1,
) {
  const ctx: ContextMonitorContextInput =
    data && typeof data === 'object' && 'context' in data ? (data.context ?? {}) : (data ?? {})
  const defaultBudget = Number(ctx.budgetChars) > 0 ? Number(ctx.budgetChars) : 4000
  const query = String(search || '').trim().toLowerCase()
  const rawProjects: readonly (ContextMonitorProjectInput | null | undefined)[] =
    Array.isArray(ctx.projects) ? ctx.projects : []
  const totalResidentChars = rawProjects.reduce((sum, item) => sum + (Number(item?.residentChars) || 0), 0)

  const projects: ContextMonitorProjectRow[] = rawProjects
    .map(item => {
      const residentChars = Number(item?.residentChars) || 0
      const budgetChars = Number(item?.budgetChars) > 0 ? Number(item?.budgetChars) : defaultBudget
      const ratio = budgetChars > 0 ? Math.min(100, Math.round(100 * residentChars / budgetChars)) : 0
      const truncated = Boolean(item?.truncated)
      const overBudget = truncated || (budgetChars > 0 && residentChars > budgetChars)
      return {
        projectId: item?.projectId ?? '',
        name: resolveProjectName(projectsMap, item?.projectId),
        residentChars,
        budgetChars,
        ratio,
        truncated,
        overBudget,
        zones: {
          preferences: { count: Number(item?.zones?.preferences?.count) || 0, chars: Number(item?.zones?.preferences?.chars) || 0 },
          pitfalls: { count: Number(item?.zones?.pitfalls?.count) || 0, chars: Number(item?.zones?.pitfalls?.chars) || 0 },
          workflows: { count: Number(item?.zones?.workflows?.count) || 0, chars: Number(item?.zones?.workflows?.chars) || 0 },
          episodes: { count: Number(item?.zones?.episodes?.count) || 0 },
        },
        turns: Number(item?.turns) || 0,
        injectedResidentChars: Number(item?.injectedResidentChars) || 0,
      }
    })
    .filter(item => !query || item.name.toLowerCase().includes(query) || String(item.projectId).toLowerCase().includes(query))
    .sort((a, b) => (b.residentChars - a.residentChars) || a.name.localeCompare(b.name))

  const rawBlocks: readonly (ContextMonitorBlockInput | null | undefined)[] =
    Array.isArray(ctx.blocks) ? ctx.blocks : []
  const sortKey: ContextMonitorSortKey = CONTEXT_SORT_KEYS.has(key) ? key : 'totalChars'
  const maxTotalChars = rawBlocks.reduce((n, row) => Math.max(n, Number(row?.totalChars) || 0), 1)
  const blocks: ContextMonitorBlockRow[] = rawBlocks
    .map(row => ({
      name: String(row?.name ?? ''),
      ...(row?.label ? { label: String(row.label) } : {}),
      count: Number(row?.count) || 0,
      totalChars: Number(row?.totalChars) || 0,
      averageChars: finiteOrNull(row?.averageChars),
      maxChars: Number(row?.maxChars) || 0,
    }))
    .filter(row => !query || row.name.toLowerCase().includes(query) || (row.label && row.label.toLowerCase().includes(query)))
    .sort((a, b) => compareBy(a, b, sortKey, direction))
    .map(row => ({ ...row, width: (100 * row.totalChars / maxTotalChars) + '%' }))

  return {
    budgetChars: defaultBudget,
    turns: Number(ctx.turns) || 0,
    injectedTurns: Number(ctx.injectedTurns) || 0,
    totalResidentChars,
    totalInjectedChars: Number(ctx.totalInjectedChars) || 0,
    averageInjectedChars: finiteOrNull(ctx.averageInjectedChars),
    maxInjectedChars: Number(ctx.maxInjectedChars) || 0,
    projects,
    blocks,
  }
}
