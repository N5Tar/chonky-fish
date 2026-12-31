// T3 Code presentPendingBackgroundWork / backgroundWorkNowItem.
import type { BackgroundTask, PresentedBackground, TimelineThread } from '../timeline-types.ts'

function kindBucket(kind: string): number {
  switch (kind) {
    case 'subagent': return 1
    case 'command': return 2
    case 'monitor': return 3
    case 'background_task': return 4
    default: return 0
  }
}

function singleKindName(kind: string): string | undefined {
  switch (kind) {
    case 'subagent': return '子智能体'
    case 'command': return '命令'
    case 'monitor': return '监控任务'
    case 'background_task': return '后台任务'
    default: return undefined
  }
}

export function presentBackground(thread: TimelineThread | null | undefined): PresentedBackground | null {
  if (!thread?.background?.length) return null
  const tasks = thread.background
  const prefix = thread.backgroundWaiting ? '等待 · ' : '运行中 · '

  if (tasks.length === 1) {
    const only = tasks[0]!
    return {
      rows: [only],
      title: prefix + (only.label || singleKindName(only.kind)),
      description: only.progress,
      startedAt: only.startedAt,
      command: only.kind !== 'subagent',
    }
  }

  // Stable O(n) counting sort across unknown(0) and the 4 known task kinds (1..4).
  const counts = [0, 0, 0, 0, 0]
  for (let i = 0; i < tasks.length; i += 1) {
    counts[kindBucket(tasks[i]!.kind)]! += 1
  }
  const offsets = [
    0,
    counts[0]!,
    counts[0]! + counts[1]!,
    counts[0]! + counts[1]! + counts[2]!,
    counts[0]! + counts[1]! + counts[2]! + counts[3]!,
  ]
  const rows = new Array<BackgroundTask>(tasks.length)
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]!
    const bucket = kindBucket(task.kind)
    rows[offsets[bucket]!] = task
    offsets[bucket]! += 1
  }

  let newest: BackgroundTask | undefined
  let nonFiniteUpdated = false
  for (let i = 0; i < rows.length; i += 1) {
    const task = rows[i]!
    if (!task.progress) continue
    if (!Number.isFinite(task.updatedAt)) {
      nonFiniteUpdated = true
      break
    }
    if (!newest || task.updatedAt > newest.updatedAt) {
      newest = task
    }
  }
  if (nonFiniteUpdated) {
    newest = rows.filter(task => task.progress).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }

  let label = ''
  if (counts[1]) label += counts[1] + ' 个子智能体'
  if (counts[2]) label += (label ? '、' : '') + counts[2] + ' 条命令'
  if (counts[3]) label += (label ? '、' : '') + counts[3] + ' 个监控任务'
  if (counts[4]) label += (label ? '、' : '') + counts[4] + ' 个后台任务'

  const description = newest
    ? newest.label + ' · ' + newest.progress
    : rows.map(task => task.label).join('，')

  return {
    rows,
    title: prefix + label,
    description,
    startedAt: undefined,
    command: counts[1] === 0,
  }
}
