// Adapted from T3 Code's RightPanelTabs and rightPanelStore (see T3-LICENSE.txt).
export interface InspectorTabBase {
  readonly key?: string
  readonly url?: string
  readonly path?: string
  readonly tree?: boolean
  readonly terminal?: boolean
  readonly number?: number
}

export interface SortRect {
  readonly left: number
  readonly right: number
}

export interface SortTransform {
  x: number
  y: number
  scaleX: number
  scaleY: number
}

export interface GroupSortArgs {
  readonly activeIndex: number
  readonly index: number
  readonly overIndex: number
  readonly rects: readonly SortRect[]
}

export interface TabScrollMetrics {
  readonly clientWidth: number
  readonly scrollWidth: number
  readonly scrollLeft: number
}

export interface TabScrollState {
  readonly overflow: boolean
  readonly left: boolean
  readonly right: boolean
}

export interface WheelScrollEvent {
  readonly ctrlKey?: boolean
  readonly deltaX: number
  readonly deltaY: number
  readonly deltaMode?: number
}

export function isWebTab<T extends InspectorTabBase>(tab: T | null | undefined): tab is T & { readonly url: string } {
  return typeof tab?.url === 'string' && !tab.path && !tab.tree && !tab.terminal
}

// T3 reuses the lowest free number without reusing the PTY identity.
export function nextTerminalNumber(tabs: readonly Pick<InspectorTabBase, 'terminal' | 'number'>[]): number {
  const limit = tabs.length + 1
  const seen = new Uint8Array(limit + 1)
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]
    const n = tab.terminal ? tab.number : undefined
    if (n !== undefined && n >= 1 && n <= limit && Number.isInteger(n)) seen[n] = 1
  }
  let number = 1
  while (seen[number]) number++
  return number
}

export function launcherIndex(index: number, count: number, key: string): number {
  if (!count) return -1
  if (key === 'ArrowDown' || key === 'ArrowRight') return (index + 1) % count
  return (index <= 0 ? count : index) - 1
}

export function tabRange<T>(tabs: readonly T[], anchor: T, end: T): T[] {
  const a = tabs.indexOf(anchor)
  const b = tabs.indexOf(end)
  return a < 0 || b < 0 || a === b ? [] : tabs.slice(Math.min(a, b), Math.max(a, b) + 1)
}

export function moveTabs<T>(tabs: T[], moving: readonly T[], target: T): T[] {
  if (!moving.length) return tabs
  const movingSet = new Set(moving)
  if (movingSet.has(target)) return tabs
  let hasTarget = false
  let targetIndex = -1
  let firstGroupIndex = -1
  let restTargetIndex = -1
  const group: T[] = []
  const rest: T[] = []
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]
    if (movingSet.has(tab)) {
      if (firstGroupIndex < 0 && tab === tab) firstGroupIndex = i
      group.push(tab)
    } else {
      if (tab === target && targetIndex < 0) {
        targetIndex = i
        restTargetIndex = rest.length
        hasTarget = true
      } else if (tab !== tab && target !== target) {
        hasTarget = true
      }
      rest.push(tab)
    }
  }
  if (!hasTarget || !group.length) return tabs
  const right = (group[0] === group[0] ? firstGroupIndex : -1) < targetIndex
  rest.splice(restTargetIndex + (right ? 1 : 0), 0, ...group)
  return rest
}

export function afterClosing<T>(
  tabs: readonly T[],
  active: T,
  removed: readonly T[],
): { tabs: T[]; active: T | undefined } {
  const removedSet = new Set(removed)
  const next: T[] = []
  let activeIndex = -1
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]
    if (activeIndex < 0 && tab === active) activeIndex = i
    if (!removedSet.has(tab)) next.push(tab)
  }
  let selected: T | undefined
  if (!removedSet.has(active)) {
    selected = active
  } else {
    for (let i = activeIndex + 1; i < tabs.length; i++) {
      const tab = tabs[i]
      if (!removedSet.has(tab)) {
        selected = tab ?? next.at(-1)
        break
      }
    }
    if (selected === undefined) selected = next.at(-1)
  }
  return { tabs: next, active: selected }
}

// The other tabs make room for the entire selected range, including its trailing gap.
export function groupSorting<TArgs extends GroupSortArgs>(
  start: number,
  count: number,
  single: (args: TArgs) => SortTransform | null,
): (args: TArgs) => SortTransform | null {
  if (count < 2) return single
  const end = start + count - 1
  return input => {
    const { activeIndex, index, overIndex, rects } = input
    if (activeIndex < start || activeIndex > end) return single(input)
    const first = rects[start]
    const last = rects[end]
    const second = rects[start + 1]
    if (!first || !last || !second) return null
    const stride = last.right - first.left + second.left - first.right
    const x = index > end && index <= overIndex ? -stride : index < start && index >= overIndex ? stride : 0
    return x ? { x, y: 0, scaleX: 1, scaleY: 1 } : null
  }
}

export function tabScroll(view: TabScrollMetrics, available: number): TabScrollState {
  const { clientWidth, scrollWidth, scrollLeft } = view
  return {
    overflow: scrollWidth > available + 1,
    left: scrollLeft > 1,
    right: scrollWidth > scrollLeft + clientWidth + 1,
  }
}

export const scrollStep = (width: number, direction: number): number => direction * Math.max(120, width * 0.75)

export function wheelDistance({ ctrlKey, deltaX, deltaY, deltaMode }: WheelScrollEvent, width: number): number {
  if (ctrlKey || Math.abs(deltaX) >= Math.abs(deltaY)) return 0
  return deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? width : 1)
}
