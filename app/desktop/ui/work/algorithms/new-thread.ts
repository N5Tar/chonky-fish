// T3 Code sidebarProjectGrouping, newThreadNoProjectIndex and CommandPaletteProjectItems.
import { sidebarFilter } from './sidebar.ts'

export interface NewThreadProject {
  readonly id: string
  readonly name?: string
  readonly path?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
  readonly pinned?: boolean
}

export interface NewThreadThread {
  readonly projectId: string
}

export interface NewThreadState<TProject extends NewThreadProject = NewThreadProject> {
  readonly projects: readonly TProject[]
  readonly threads: readonly NewThreadThread[]
}

export interface NewThreadRow<TProject extends NewThreadProject = NewThreadProject> {
  readonly id: string
  readonly name: string
  readonly detail?: string
  readonly project?: TProject
  readonly shortcut?: string
}

const DEFAULT_SCRATCH_LABEL = '无项目'
const scratch: NewThreadProject = { id: 'scratch', name: DEFAULT_SCRATCH_LABEL, scratch: true }

export function newThreadProjects<TProject extends NewThreadProject = NewThreadProject>(
  { projects, threads }: NewThreadState<TProject>,
  currentId?: string | null,
): (TProject | NewThreadProject)[] {
  const recent = new Map<string, number>()
  for (const thread of threads) {
    if (!recent.has(thread.projectId)) recent.set(thread.projectId, recent.size)
  }
  const rank = (project: NewThreadProject): number => project.id === currentId ? 0 : project.pinned ? 1 : 2
  const rows: (TProject | NewThreadProject)[] = projects
    .filter(p => !p.unavailable)
    .sort((a, b) => rank(a) - rank(b) || (recent.get(a.id) ?? recent.size) - (recent.get(b.id) ?? recent.size))
  const existing = projects.find(p => p.scratch)
  if (existing && (existing.unavailable || existing.pinned || existing.id === currentId)) return rows
  const regular = rows.filter(p => !p.scratch)
  const pinned = regular.filter(p => p.pinned).length
  regular.splice(Math.min(regular.length, pinned + 1), 0, existing || scratch)
  return regular
}

export function filterProjectRows<TProject extends NewThreadProject = NewThreadProject>(
  projects: readonly TProject[],
  currentId: string | null | undefined,
  query: string,
  scratchLabel = DEFAULT_SCRATCH_LABEL,
): NewThreadRow<TProject>[] {
  const matches = sidebarFilter(query)
  let number = 0
  const rows: NewThreadRow<TProject>[] = []
  for (const project of projects) {
    const current = project.id === currentId
    const name = project.scratch ? scratchLabel : (project.name ?? '')
    const detail = project.scratch ? '' : [current && '当前', '本地', project.path].filter(Boolean).join(' · ')
    const matched = project.scratch
      ? matches([name, project.name, detail, 'no project without project none'])
      : matches([name, detail, 'local'])
    if (!matched) continue
    const shortcut = project.scratch ? '⌥⌘N' : ++number <= 9 ? '⌘' + number : ''
    rows.push({ id: project.id, name, detail, project, shortcut })
  }
  return rows
}
