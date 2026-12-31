export interface MonitorWaitInterval {
  readonly start: number
  readonly end: number
}

export function mergeMonitorWaitIntervals(intervals: readonly MonitorWaitInterval[]): number | null {
  if (!intervals.length) return null
  const ordered = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end)
  const first = ordered.at(0)
  if (!first) return null
  let start = first.start
  let end = first.end
  let total = 0
  for (const next of ordered.slice(1)) {
    if (next.start <= end) end = Math.max(end, next.end)
    else {
      total += end - start
      start = next.start
      end = next.end
    }
  }
  return total + end - start
}
