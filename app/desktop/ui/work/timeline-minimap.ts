// T3 Code TimelineMinimap, adapted to the workbench's keyed DOM timeline.
import { element } from './elements.ts'
import { icon } from './activity.ts'
import { minimapItems, minimapPreview } from './algorithms/minimap-items.ts'
import { forwardWheelToTimeline, stopGlide } from './algorithms/timeline-minimap-wheel.ts'
import {
  TIMELINE_MINIMAP_MIN_ITEMS,
  isTimelineMinimapTurnVisible,
  minimapTarget,
  minimapViewport,
  resolveTimelineMinimapAvailableGutter,
  resolveTimelineMinimapCurrentIndex,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapHitStrip,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
} from './algorithms/timeline-minimap.ts'
import type {
  TimelineHistory,
  TimelineHistoryIndexItem,
  TimelineMinimapController,
  TimelineRow,
  TimelineThread,
} from './timeline-types.ts'

interface MinimapItem extends TimelineHistoryIndexItem {
  readonly rowIndex: number
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

export function createTimelineMinimap(
  root: HTMLElement,
  feed: HTMLElement,
  messages: HTMLElement,
  history: TimelineHistory,
): TimelineMinimapController {
  const rail = root.querySelector('.minimap-rail') as HTMLElement
  const track = root.querySelector('.minimap-track') as HTMLElement
  const prev = root.querySelector('.minimap-prev') as HTMLButtonElement
  const next = root.querySelector('.minimap-next') as HTMLButtonElement
  const preview = root.querySelector('.minimap-preview') as HTMLElement
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  prev.append(icon('arrow'))
  next.append(icon('arrow'))
  let items: MinimapItem[] = []
  let strips: HTMLSpanElement[] = []
  let indices: number[] = []
  let active: number | null = null
  let current: number | null = null
  let frame: number | null = null
  let pressed = false
  let navigating = false
  let settle: ReturnType<typeof setTimeout> | undefined
  let cursor: string | null = null
  let visible: TimelineRow[] = []
  let earlier: TimelineHistoryIndexItem[] = []
  let loading: AbortController | null = null
  let indexing: AbortController | null = null

  const top = (index: number): string => resolveTimelineMinimapTopPercent(index, items.length) + '%'

  function activate(index: number | null, force = false): void {
    if (index === active && !force) return
    active = index
    for (const [i, strip] of strips.entries()) {
      const distance = index == null ? Infinity : Math.abs(index - i)
      if (distance <= 2) strip.dataset.distance = String(distance)
      else if (strip.hasAttribute('data-distance')) strip.removeAttribute('data-distance')
    }
    const item = index != null ? items[index] : undefined
    preview.hidden = !item
    if (!item || index == null) {
      if (preview.firstElementChild) preview.firstElementChild.textContent = ''
      if (preview.lastElementChild) preview.lastElementChild.textContent = ''
      track.setAttribute('aria-label', '跳转到消息')
      return
    }
    const user = minimapPreview(item.user, true) || '用户消息'
    if (preview.firstElementChild) preview.firstElementChild.textContent = user
    if (preview.lastElementChild) preview.lastElementChild.textContent = minimapPreview(item.assistant)
    preview.style.top = top(index)
    track.setAttribute('aria-label', '跳转到消息，' + user)
  }

  function refresh(): void {
    frame = null
    if (root.hidden) return
    const viewport = feed.getBoundingClientRect()
    const column = messages.hidden ? document.getElementById('composer')! : messages
    const gap = column.getBoundingClientRect().left - viewport.left
    const outsideAvatarGutter = !messages.hidden && messages.dataset.avatarLayout === 'outside'
      ? (parseFloat(getComputedStyle(messages).getPropertyValue('--msg-avatar-gutter')) || 0)
      : 0
    const sideGutter = resolveTimelineMinimapAvailableGutter(gap, outsideAvatarGutter)
    const range = minimapViewport(
      messages.childElementCount,
      i => messages.children[i]!.getBoundingClientRect(),
      viewport,
    )
    current = resolveTimelineMinimapCurrentIndex({
      visibleStart: range.current,
      visibleEnd: range.end,
      rowIndices: indices,
    })
    const atEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 1
    const { left, width } = resolveTimelineMinimapHitStrip(sideGutter)
    root.style.height = viewport.height + 'px'
    root.dataset.persistentGutter = String(resolveTimelineMinimapHasPersistentGutter(sideGutter))
    rail.style.left = left + 'px'
    rail.style.width = width + 'px'
    rail.classList.toggle('compact', !resolveTimelineMinimapNavigationInteractive(width))
    prev.disabled = current == null || current === 0
    next.disabled = current == null || atEnd || current >= items.length - 1
    for (const [i, strip] of strips.entries()) {
      const inView = String(isTimelineMinimapTurnVisible(indices[i]!, indices[i + 1], range.start, range.end))
      if (strip.dataset.inView !== inView) strip.dataset.inView = inView
    }
  }

  function schedule(): void {
    if (root.hidden || frame !== null) return
    // Occluded WKWebViews suspend animation frames even during a state restore.
    if (document.hidden) refresh()
    else frame = requestAnimationFrame(refresh)
  }

  async function indexHistory(before: string | null, signal: AbortSignal): Promise<void> {
    let cursorId = before
    while (cursorId) {
      const page = await history.index(cursorId)
      if (signal.aborted || !page?.ok || !page.items?.length) return
      earlier = page.items.concat(earlier)
      sync()
      const firstId = page.items[0]!.id
      cursorId = page.more && firstId !== cursorId ? firstId : null
    }
  }

  function update(rows: readonly TimelineRow[], thread?: TimelineThread | null): void {
    visible = [...rows]
    if (!thread) cancelJump()
    const start = thread?.historyTruncated ? thread.messages?.[0]?.id ?? 'latest' : null
    if (cursor !== start) {
      cursor = start
      earlier = []
      indexing?.abort()
      if (start) {
        indexing = new AbortController()
        void indexHistory(start, indexing.signal)
      }
    }
    sync()
  }

  function sync(): void {
    const firstLayout = root.hidden
    const before = active != null ? items[active] : undefined
    const count = items.length
    const minimapRows: Array<{ id: string; text?: string; role: string }> = visible.map(row => (
      row.role === 'compaction' ? { id: row.id, role: row.role } : row
    ))
    items = minimapItems(minimapRows, earlier)
    root.hidden = items.length < TIMELINE_MINIMAP_MIN_ITEMS
    if (root.hidden) {
      stopGlide(feed)
      settled()
      activate(null)
      return
    }
    indices = items.map(item => item.rowIndex)
    if (strips.length !== items.length) {
      strips = items.map((_, i) => {
        const strip = el('span')
        strip.setAttribute('aria-hidden', 'true')
        strip.dataset.minimapStrip = ''
        strip.style.top = top(i)
        return strip
      })
      track.replaceChildren(...strips)
      rail.style.height = resolveTimelineMinimapHeightStyle(items.length)
    }
    if (before) {
      const index = items.findIndex(item => item.id === before.id)
      if (index < 0) activate(null)
      else if (
        index !== active ||
        items[index]!.user !== before.user ||
        items[index]!.assistant !== before.assistant ||
        count !== items.length
      ) {
        activate(index, true)
      }
    }
    if (firstLayout) refresh()
    else schedule()
  }

  function settled(): void {
    navigating = false
    clearTimeout(settle)
    settle = undefined
  }

  // Older WebKit lacks scrollend. Ignore bottom-pinning snapshots until the
  // smooth jump stops, including its first frame before scrollTop changes.
  function scrolling(): void {
    if (navigating) {
      clearTimeout(settle)
      settle = setTimeout(settled, 150)
    }
    schedule()
  }

  function cancelJump(): void {
    loading?.abort()
    loading = null
    root.removeAttribute('aria-busy')
  }

  async function jump(index: number | null): Promise<void> {
    cancelJump()
    if (index == null) return
    const item = items[index]
    if (!item) return
    let targetIndex = index
    if (item.rowIndex < 0) {
      loading = new AbortController()
      const { signal } = loading
      root.setAttribute('aria-busy', 'true')
      const loaded = await history.loadThrough(item.id, signal)
      if (signal.aborted) return
      cancelJump()
      if (!loaded) return
      targetIndex = items.findIndex(entry => entry.id === item.id)
      if (targetIndex < 0) return
    }
    const row = messages.children[indices[targetIndex]!]
    if (!row) return
    revealRow(row)
  }

  function revealRow(target: Element | Range): void {
    cancelJump()
    stopGlide(feed)
    const targetTop = minimapTarget(feed.scrollTop, target.getBoundingClientRect().top, feed.getBoundingClientRect().top)
    navigating = true
    feed.scrollTo({ top: targetTop, behavior: reduced.matches ? 'auto' : 'smooth' })
    scrolling()
  }

  function hit(event: MouseEvent): number | null {
    const rect = track.getBoundingClientRect()
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    })
  }

  prev.addEventListener('click', () => {
    if (current !== null) void jump(current - 1)
  })
  next.addEventListener('click', () => {
    if (current !== null) void jump(current + 1)
  })
  track.addEventListener('click', event => {
    void jump(event.detail === 0 && active !== null ? active : hit(event))
    track.blur()
  })
  track.addEventListener('focus', () => activate(active ?? current ?? 0))
  track.addEventListener('blur', () => activate(null))
  track.addEventListener('keydown', event => {
    const index = active ?? current ?? 0
    switch (event.key) {
      case 'ArrowDown': activate(Math.min(items.length - 1, index + 1)); break
      case 'ArrowUp': activate(Math.max(0, index - 1)); break
      case 'Home': activate(0); break
      case 'End': activate(items.length - 1); break
      case 'Enter': case ' ': void jump(index); break
      default: return
    }
    event.preventDefault()
  })
  track.addEventListener('mousedown', event => event.preventDefault())
  track.addEventListener('mousemove', event => {
    if (!event.buttons || pressed) activate(hit(event))
  })
  track.addEventListener('mouseleave', () => activate(null))
  // A selection drag that started in the conversation must pass through.
  rail.addEventListener('mousedown', () => { pressed = true })
  rail.addEventListener('mousemove', event => {
    if (event.buttons && !pressed) rail.classList.add('pass-through')
  })
  function release(): void {
    pressed = false
    rail.classList.remove('pass-through')
  }
  window.addEventListener('mouseup', release, true)
  window.addEventListener('blur', release)
  root.addEventListener('wheel', event => forwardWheelToTimeline(event, feed), { passive: false })
  feed.addEventListener('scroll', scrolling)
  feed.addEventListener('scrollend', settled)
  const observer = new ResizeObserver(schedule)
  observer.observe(feed)
  observer.observe(messages)
  return { update, refresh, revealRow, navigating: () => navigating }
}
