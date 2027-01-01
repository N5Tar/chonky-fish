// T3 Code presentPendingBackgroundWork / backgroundWorkNowItem.
import { defaultWorkTranslate } from './work-copy.ts'
import type { BackgroundTask, PresentedBackground, TimelineThread, WorkTranslate } from '../timeline-types.ts'

function kindBucket(kind: string): number {
  switch (kind) {
    case 'subagent': return 1
    case 'command': return 2
    case 'monitor': return 3
    case 'background_task': return 4
    default: return 0
  }
}

function singleKindName(kind: string, translate: WorkTranslate): string | undefined {
  switch (kind) {
    case 'subagent': return translate('agent.defaultName')
    case 'command': return translate('background.kind.command')
    case 'monitor': return translate('background.kind.monitor')
    case 'background_task': return translate('background.kind.task')
    default: return undefined
  }
}

export function presentBackground(
  thread: TimelineThread | null | undefined,
  translate: WorkTranslate = defaultWorkTranslate,
): PresentedBackground | null {
  if (!thread?.background?.length) return null
  const tasks = thread.background
  const prefix = translate(thread.backgroundWaiting ? 'background.waitingPrefix' : 'background.runningPrefix')

  if (tasks.length === 1) {
    const only = tasks[0]!
    return {
      rows: [only],
      title: prefix + (only.label || singleKindName(only.kind, translate)),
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

  const parts: string[] = []
  if (counts[1]) parts.push(translate(counts[1] === 1 ? 'background.count.subagentOne' : 'agent.groupTitle', { count: counts[1] }))
  if (counts[2]) parts.push(translate(counts[2] === 1 ? 'background.count.commandOne' : 'background.count.command', { count: counts[2] }))
  if (counts[3]) parts.push(translate(counts[3] === 1 ? 'background.count.monitorOne' : 'background.count.monitor', { count: counts[3] }))
  if (counts[4]) parts.push(translate(counts[4] === 1 ? 'background.count.taskOne' : 'background.count.task', { count: counts[4] }))
  const label = parts.join(translate('composer.listSeparator'))

  const description = newest
    ? newest.label + ' · ' + newest.progress
    : rows.map(task => task.label).join(translate('background.labelSeparator'))

  return {
    rows,
    title: prefix + label,
    description,
    startedAt: undefined,
    command: counts[1] === 0,
  }
}
