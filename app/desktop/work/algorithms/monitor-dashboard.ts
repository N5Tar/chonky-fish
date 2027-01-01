import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type {
  MonitorDashboard,
  MonitorHealth,
  MonitorQuery,
  MonitorTask,
  MonitorUsage,
} from '../call-monitor-types.ts'

export interface MonitorDashboardInput {
  readonly tasks: readonly MonitorTask[]
  readonly skillTurns: number
  readonly turns: number
  readonly usage: MonitorUsage | null
  readonly usagePending?: boolean
  readonly hitByDate: ReadonlyMap<string, number>
  readonly health: MonitorHealth
  readonly now: number
}

const localDate = (time: number): string => {
  const date = new Date(time)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function daysInScope(query: MonitorQuery, now: number): string[] {
  if (query.days === 0) return []
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const count = Math.min(query.days, DESKTOP.work.monitor.maxTrendDays)
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(today)
    day.setDate(today.getDate() - count + index + 1)
    return localDate(day.getTime())
  })
}

function median(sorted: readonly number[]): number | null {
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function duration(task: MonitorTask): number | null {
  return Number.isFinite(task.durationMs) && task.durationMs !== null && task.durationMs >= 0 ? task.durationMs : null
}

export function monitorDashboard(query: MonitorQuery, input: MonitorDashboardInput): MonitorDashboard {
  const scoped = input.tasks.filter(task => !query.projectId || task.projectId === query.projectId)
  const byDate = new Map<string, MonitorTask[]>()
  const start = new Map<MonitorTask, number>()
  for (const task of scoped) {
    const at = Date.parse(task.startedAt)
    start.set(task, at)
    const key = localDate(at)
    const rows = byDate.get(key)
    if (rows) rows.push(task)
    else byDate.set(key, [task])
  }
  const filtered = query.status ? scoped.filter(task => task.status === query.status) : scoped
  const search = query.search?.trim().toLocaleLowerCase()
  const matchedRows = search ? filtered.filter(task =>
    task.title.toLocaleLowerCase().includes(search) || task.taskId.toLocaleLowerCase().includes(search) ||
    ('#' + task.taskId.slice(0, 8)).toLocaleLowerCase().includes(search) || task.projectId.toLocaleLowerCase().includes(search),
  ) : filtered
  const direction = query.direction ?? -1
  const sort = query.sort ?? 'time'
  const key = (task: MonitorTask) => sort === 'duration' ? duration(task) : sort === 'time' ? start.get(task) : task[sort]
  const sorted = [...matchedRows].sort((left, right) => {
    const a = key(left), b = key(right)
    if (a === null || a === undefined) return b === null || b === undefined ? left.taskId.localeCompare(right.taskId) : 1
    if (b === null || b === undefined) return -1
    return (a - b) * direction || left.taskId.localeCompare(right.taskId)
  })
  const pageSize = DESKTOP.work.monitor.pageSize
  const page = Math.max(0, Math.min(Math.ceil(sorted.length / pageSize) - 1, Math.floor(query.page ?? 0)))
  const sortedDurations = (rows: MonitorTask[]) => rows.map(duration).filter(value => value !== null).sort((a, b) => a - b)
  const durations = sortedDurations(scoped)
  const completed = scoped.filter(task => task.status === 'completed').length
  const failed = scoped.filter(task => task.status === 'failed').length
  const trendDates = query.days === 0
    ? [...new Set([...byDate.keys(), ...input.hitByDate.keys()])]
      .filter(date => /^\d{4}-\d{2}-\d{2}$/u.test(date)).sort().slice(-DESKTOP.work.monitor.maxTrendDays)
    : daysInScope(query, input.now)
  const trend = trendDates.map(date => {
    const rows = byDate.get(date) ?? []
    return {
      date,
      total: rows.length,
      failed: rows.filter(task => task.status === 'failed').length,
      completed: rows.filter(task => task.status === 'completed').length,
      medianMs: median(sortedDurations(rows)),
      hitRate: input.hitByDate.get(date) ?? null,
    }
  })
  return {
    summary: {
      total: scoped.length,
      completed,
      failed,
      retried: scoped.some(task => task.retries === null) ? null : scoped.filter(task => (task.retries ?? 0) > 0).length,
      verified: null,
      medianMs: median(durations),
      p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
      skillTurns: input.skillTurns,
      turns: input.turns,
    },
    trend,
    recent: scoped.sort((a, b) => (start.get(b) ?? 0) - (start.get(a) ?? 0)).slice(0, DESKTOP.work.monitor.recent),
    tasks: sorted.slice(page * pageSize, (page + 1) * pageSize),
    matched: sorted.length,
    page,
    pageSize,
    usage: input.usage,
    ...(input.usagePending === undefined ? {} : { usagePending: input.usagePending }),
    health: input.health,
  }
}
