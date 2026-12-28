export const DEFAULT_BOTTOM_THRESHOLD = 20

export function isNearBottom({ scrollHeight, clientHeight, scrollTop }, threshold = DEFAULT_BOTTOM_THRESHOLD) {
  return scrollHeight - clientHeight - scrollTop < threshold
}

export function findFirstVisibleRowIndex(count, getRowRect, viewport) {
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (getRowRect(mid).bottom <= viewport.top) lo = mid + 1
    else hi = mid
  }
  return lo < count ? lo : Math.max(0, count - 1)
}

export function captureScrollAnchor(items, getRowRect, viewport, getIndex = findFirstVisibleRowIndex) {
  if (!items?.length) return null
  const start = getIndex(items.length, getRowRect, viewport)
  const item = items[start]
  if (!item) return null
  return { id: item.id, offset: getRowRect(start).top - viewport.top }
}

export function computeAnchorScrollTop(currentScrollTop, rowTop, feedTop, anchorOffset) {
  return currentScrollTop + (rowTop - feedTop - anchorOffset)
}
