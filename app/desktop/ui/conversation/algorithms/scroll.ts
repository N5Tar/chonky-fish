export const DEFAULT_BOTTOM_THRESHOLD = 20

export interface ScrollMetrics {
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly scrollTop: number
}

export interface RowRect {
  readonly top: number
  readonly bottom: number
}

export interface ScrollAnchor {
  readonly id: string
  readonly offset: number
}

export interface ScrollItem {
  readonly id: string
}

export type VisibleRowIndexFn<TRect extends RowRect = RowRect> = (
  count: number,
  getRowRect: (index: number) => TRect,
  viewport: TRect,
) => number

export function isNearBottom({ scrollHeight, clientHeight, scrollTop }: ScrollMetrics, threshold = DEFAULT_BOTTOM_THRESHOLD): boolean {
  return scrollHeight - clientHeight - scrollTop < threshold
}

export function findFirstVisibleRowIndex(
  count: number,
  getRowRect: (index: number) => RowRect,
  viewport: RowRect,
): number {
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (getRowRect(mid).bottom <= viewport.top) lo = mid + 1
    else hi = mid
  }
  return lo < count ? lo : Math.max(0, count - 1)
}

export function captureScrollAnchor<TRect extends RowRect = RowRect>(
  items: readonly ScrollItem[] | null | undefined,
  getRowRect: (index: number) => TRect,
  viewport: TRect,
  getIndex: VisibleRowIndexFn<TRect> = findFirstVisibleRowIndex,
): ScrollAnchor | null {
  if (!items?.length) return null
  const start = getIndex(items.length, getRowRect, viewport)
  const item = items[start]
  if (!item) return null
  return { id: item.id, offset: getRowRect(start).top - viewport.top }
}

export function computeAnchorScrollTop(
  currentScrollTop: number,
  rowTop: number,
  feedTop: number,
  anchorOffset: number,
): number {
  return currentScrollTop + (rowTop - feedTop - anchorOffset)
}
