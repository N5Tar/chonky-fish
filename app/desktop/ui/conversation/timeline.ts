import { currentLocale } from '../i18n.ts'
import {
  messageSpeakerSignature,
  resolveMessageAvatarLayout,
  type ConversationSpeaker,
} from './algorithms/avatar-layout.ts'
import {
  captureScrollAnchor,
  computeAnchorScrollTop,
  DEFAULT_BOTTOM_THRESHOLD,
  findFirstVisibleRowIndex,
  isNearBottom,
  type ScrollAnchor,
  type ScrollItem,
  type VisibleRowIndexFn,
} from './algorithms/scroll.ts'

export type ReconcileSpeaker = ConversationSpeaker

export interface DefaultShouldUpdateItem {
  readonly id: string
  readonly role: string
  readonly text?: string | null
  readonly title?: string
  readonly status?: string
  readonly startedAt?: string | null
  readonly completedAt?: string | null
  readonly expanded?: boolean
  readonly hideMeta?: boolean
  readonly retry?: string | null
  readonly forkable?: boolean
  readonly forking?: boolean
}

export interface ReconcileRowInfo<TItem extends { readonly id: string; readonly role: string }> {
  readonly streaming: boolean
  readonly locale: string
  readonly context?: string
  readonly last?: TItem
}

export interface ReconcileRowEntry<
  TItem extends { readonly id: string; readonly role: string },
  TSpeaker extends ReconcileSpeaker = ReconcileSpeaker,
> {
  readonly row: HTMLElement
  hasAvatar?: boolean
  pending?: boolean
  avatarSignature?: string
  locale?: string
  streaming?: boolean
  context?: string
  message?: TItem
  readonly updateAvatar?: ((speaker: TSpeaker | null) => void) | null
  update(item: TItem, streaming?: boolean, context?: string): void
  dispose?(): void
}

export function defaultShouldUpdateRow<TItem extends DefaultShouldUpdateItem>(
  entry: { readonly message?: TItem; readonly locale?: string; readonly streaming?: boolean; readonly context?: string } | null | undefined,
  item: TItem,
  { streaming, locale, context }: Pick<ReconcileRowInfo<TItem>, 'streaming' | 'locale' | 'context'>,
): boolean {
  const last = entry?.message
  if (!last) return true
  return entry.locale !== locale ||
    entry.streaming !== streaming ||
    entry.context !== context ||
    item.text !== last.text ||
    item.title !== last.title ||
    item.status !== last.status ||
    item.role !== last.role ||
    item.startedAt !== last.startedAt ||
    item.completedAt !== last.completedAt ||
    item.expanded !== last.expanded ||
    item.hideMeta !== last.hideMeta ||
    item.retry !== last.retry ||
    item.forkable !== last.forkable ||
    item.forking !== last.forking
}

export interface ReconcileRowsOptions<
  TItem extends { readonly id: string; readonly role: string },
  TSpeaker extends ReconcileSpeaker = ReconcileSpeaker,
  TEntry extends ReconcileRowEntry<TItem, TSpeaker> = ReconcileRowEntry<TItem, TSpeaker>,
> {
  readonly speakers?: ReadonlyArray<TSpeaker | null | undefined>
  readonly live?: boolean
  readonly context?: string
  readonly locale?: string
  readonly createRow: (item: TItem, speaker: TSpeaker | null, index: number) => TEntry
  readonly shouldRecreate?: (entry: TEntry, item: TItem, speaker: TSpeaker | null, last: TItem) => boolean
  readonly shouldUpdate?: (entry: TEntry, item: TItem, info: ReconcileRowInfo<TItem>) => boolean
  readonly beforeUpdate?: (entryRow: HTMLElement, item: TItem, last: TItem) => (() => void) | null | undefined
}

/**
 * Incrementally reconcile keyed message rows inside container.
 * Preserves untouched DOM nodes, reading position, selections and collapse states.
 */
export function reconcileRows<
  TItem extends { readonly id: string; readonly role: string },
  TSpeaker extends ReconcileSpeaker = ReconcileSpeaker,
  TEntry extends ReconcileRowEntry<TItem, TSpeaker> = ReconcileRowEntry<TItem, TSpeaker>,
>(
  container: HTMLElement,
  entries: Map<string, TEntry>,
  messages: readonly TItem[],
  {
    speakers = [],
    live = false,
    context,
    locale = currentLocale(),
    createRow,
    shouldRecreate,
    shouldUpdate = defaultShouldUpdateRow,
    beforeUpdate,
  }: ReconcileRowsOptions<TItem, TSpeaker, TEntry>,
): void {
  const count = messages.length
  if (entries.size > 0) {
    if (count === 0) {
      for (const entry of entries.values()) {
        entry.dispose?.()
        entry.row.remove()
      }
      entries.clear()
    } else {
      const ids = new Set<string>()
      for (let i = 0; i < count; i++) ids.add(messages[i].id)
      for (const [id, entry] of entries) {
        if (ids.has(id)) continue
        entry.dispose?.()
        entry.row.remove()
        entries.delete(id)
      }
    }
  }
  let node: ChildNode | null = container.firstChild
  for (let index = 0; index < count; index++) {
    const item = messages[index]
    const speaker = speakers[index] ?? null
    const speakerSig = messageSpeakerSignature(speaker)
    const existing = entries.get(item.id)
    const last = existing?.message
    const streaming = Boolean(live && item.role === 'assistant' && index === count - 1)
    let entry: TEntry
    if (
      !existing || !last ||
      item.role !== last.role ||
      (shouldRecreate ? shouldRecreate(existing, item, speaker, last) : Boolean(existing.hasAvatar) !== Boolean(speaker))
    ) {
      if (existing?.row === node) node = node.nextSibling
      existing?.dispose?.()
      existing?.row.remove()
      entry = createRow(item, speaker, index)
      entry.avatarSignature = speakerSig
      entries.set(item.id, entry)
    } else {
      entry = existing
      if (entry.hasAvatar && entry.avatarSignature !== speakerSig) {
        entry.updateAvatar?.(speaker)
        entry.avatarSignature = speakerSig
      }
    }
    if (entry.row !== node) container.insertBefore(entry.row, node)
    node = entry.row.nextSibling
    if (shouldUpdate(entry, item, { streaming, locale, context, last })) {
      const restoreSelection = last && item.role === 'assistant' && (streaming || entry.streaming || ('text' in item && 'text' in last && item.text !== last.text))
        ? beforeUpdate?.(entry.row, item, last)
        : null
      entry.update(item, streaming, context)
      restoreSelection?.()
      entry.locale = locale
      entry.streaming = streaming
      entry.context = context
      entry.message = item
    }
  }
}

export interface TrackTimelineSelectionOptions {
  readonly highlightName?: string
  readonly activeClass?: string
}

// WKWebView paints native selection across inter-row gaps. Paint only real ranges via CSS.highlights.
export function trackTimelineSelection(
  views: ReadonlyArray<Node | null | undefined>,
  { highlightName = 'work-text', activeClass = 'timeline-selection' }: TrackTimelineSelectionOptions = {},
): () => void {
  if (typeof window === 'undefined' || !('Highlight' in window) || typeof CSS === 'undefined' ||
      !CSS.highlights || !CSS.supports('selector(::highlight(' + highlightName + '))')) {
    return () => {}
  }
  const HighlightCtor = window.Highlight
  const highlights = CSS.highlights
  const onSelectionChange = () => {
    const selection = document.getSelection()
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null
    const active = Boolean(range && views.some(view => view && range.intersectsNode(view)))
    document.documentElement.classList.toggle(activeClass, active)
    if (active && range) highlights.set(highlightName, new HighlightCtor(range))
    else highlights.delete(highlightName)
  }
  document.addEventListener('selectionchange', onSelectionChange)
  return () => {
    document.removeEventListener('selectionchange', onSelectionChange)
    highlights.delete(highlightName)
    document.documentElement.classList.remove(activeClass)
  }
}

export function syncContainerAvatarLayout(
  feed: HTMLElement | null | undefined,
  messages: HTMLElement | null | undefined,
  { edgePadding = 8 }: { readonly edgePadding?: number } = {},
): boolean {
  if (!feed || !messages || messages.hidden || !feed.clientWidth) return false
  const feedRect = feed.getBoundingClientRect()
  const colRect = messages.getBoundingClientRect()
  const leftGap = colRect.left - feedRect.left
  const rightGap = feedRect.left + feed.clientWidth - colRect.right
  const gutter = parseFloat(getComputedStyle(messages).getPropertyValue('--msg-avatar-gutter')) || 0
  const nextLayout = resolveMessageAvatarLayout(leftGap - edgePadding, rightGap - edgePadding, gutter)
  if (messages.dataset.avatarLayout === nextLayout) return false
  messages.dataset.avatarLayout = nextLayout
  return true
}

export interface ScrollControllerState {
  bottom: boolean
  scrollTop: number
  anchor?: ScrollAnchor | null
}

export interface ScrollControllerOptions {
  readonly feed: HTMLElement
  readonly messages: HTMLElement
  readonly latestButton?: HTMLElement | null
  readonly threshold?: number
  readonly isSelecting?: () => boolean
  readonly getVisibleIndex?: VisibleRowIndexFn<DOMRect>
}

export interface ScrollController {
  bind(nextState?: ScrollControllerState | null): void
  readonly state: ScrollControllerState
  readonly restored: boolean
  setRestored(value: boolean): void
  atBottom(): boolean
  remember(): void
  trackScroll(): void
  capture(visible?: readonly ScrollItem[]): void
  restore(rows: ReadonlyMap<string, { readonly row: HTMLElement }>, options?: { readonly navigating?: boolean }): void
  toEnd(): void
}

export function createScrollController({
  feed,
  messages,
  latestButton,
  threshold = DEFAULT_BOTTOM_THRESHOLD,
  isSelecting = () => false,
  getVisibleIndex = findFirstVisibleRowIndex,
}: ScrollControllerOptions): ScrollController {
  let state: ScrollControllerState = { bottom: true, scrollTop: 0, anchor: null }
  let restored = false

  const atBottom = (): boolean => isNearBottom(feed, threshold)
  const setLatestHidden = (hidden: boolean): void => {
    if (latestButton) latestButton.hidden = hidden
  }

  function bind(nextState?: ScrollControllerState | null): void {
    state = nextState || { bottom: true, scrollTop: 0, anchor: null }
    restored = false
  }

  function remember(): void {
    if (!state || !feed.clientHeight) return
    state.anchor = null
    state.scrollTop = feed.scrollTop
    state.bottom = atBottom()
    setLatestHidden(state.bottom)
  }

  // WebKit can emit scroll events after layout or switch. Only treat genuine offset changes as scrolling.
  function trackScroll(): void {
    if (restored && state && feed.scrollTop !== state.scrollTop) remember()
  }

  function capture(visible?: readonly ScrollItem[]): void {
    if (!restored || !state || !feed.clientHeight) return
    trackScroll()
    if (state.bottom || state.anchor || !visible?.length) return
    const viewport = feed.getBoundingClientRect()
    state.anchor = captureScrollAnchor(
      visible,
      (i: number): DOMRect => messages.children[i].getBoundingClientRect(),
      viewport,
      getVisibleIndex,
    )
  }

  function toEnd(): void {
    feed.scrollTop = feed.scrollHeight
    remember()
  }

  function restore(
    rows: ReadonlyMap<string, { readonly row: HTMLElement }>,
    { navigating = false }: { readonly navigating?: boolean } = {},
  ): void {
    if (!state || !feed.clientHeight) return
    restored = true
    if (navigating) return
    const row = state.anchor && rows.get(state.anchor.id)?.row
    if (row && state.anchor) {
      feed.scrollTop = computeAnchorScrollTop(
        feed.scrollTop,
        row.getBoundingClientRect().top,
        feed.getBoundingClientRect().top,
        state.anchor.offset,
      )
      state.scrollTop = feed.scrollTop
      setLatestHidden(atBottom())
      return
    }
    if (state.bottom) {
      if (isSelecting()) {
        setLatestHidden(atBottom())
        return
      }
      toEnd()
      return
    }
    if (feed.scrollTop !== state.scrollTop) feed.scrollTop = state.scrollTop
    remember()
  }

  return {
    bind,
    get state() { return state },
    get restored() { return restored },
    setRestored(value: boolean) { restored = Boolean(value) },
    atBottom,
    remember,
    trackScroll,
    capture,
    restore,
    toEnd,
  }
}
