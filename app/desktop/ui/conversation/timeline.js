import { currentLocale } from '../i18n.js'
import { messageSpeakerSignature, resolveMessageAvatarLayout } from './algorithms/avatar-layout.js'
import { captureScrollAnchor, computeAnchorScrollTop, DEFAULT_BOTTOM_THRESHOLD, findFirstVisibleRowIndex, isNearBottom } from './algorithms/scroll.js'

export function defaultShouldUpdateRow(entry, item, { streaming, locale, context }) {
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

/**
 * Incrementally reconcile keyed message rows inside container.
 * Preserves untouched DOM nodes, reading position, selections and collapse states.
 */
export function reconcileRows(container, entries, messages, {
  speakers = [],
  live = false,
  context,
  locale = currentLocale(),
  createRow,
  shouldRecreate,
  shouldUpdate = defaultShouldUpdateRow,
  beforeUpdate,
} = {}) {
  const ids = new Set(messages.map(item => item.id))
  for (const [id, entry] of entries) {
    if (ids.has(id)) continue
    entry.dispose?.()
    entry.row.remove()
    entries.delete(id)
  }
  let node = container.firstChild
  for (let index = 0; index < messages.length; index++) {
    const item = messages[index]
    const speaker = speakers[index] ?? null
    const speakerSig = messageSpeakerSignature(speaker)
    let entry = entries.get(item.id)
    const last = entry?.message
    const streaming = Boolean(live && item.role === 'assistant' && index === messages.length - 1)
    const needsRecreate = !last ||
      item.role !== last.role ||
      (shouldRecreate ? shouldRecreate(entry, item, speaker, last) : Boolean(entry.hasAvatar) !== Boolean(speaker))
    if (needsRecreate) {
      if (entry?.row === node) node = node.nextSibling
      entry?.dispose?.()
      entry?.row.remove()
      entry = createRow(item, speaker, index)
      entry.avatarSignature = speakerSig
      entries.set(item.id, entry)
    } else if (entry.hasAvatar && entry.avatarSignature !== speakerSig) {
      entry.updateAvatar?.(speaker)
      entry.avatarSignature = speakerSig
    }
    if (entry.row !== node) container.insertBefore(entry.row, node)
    node = entry.row.nextSibling
    if (shouldUpdate(entry, item, { streaming, locale, context, last })) {
      const restoreSelection = last && item.role === 'assistant' && (streaming || entry.streaming || item.text !== last.text)
        ? beforeUpdate?.(entry.row, item, last) : null
      entry.update(item, streaming, context)
      restoreSelection?.()
      entry.locale = locale
      entry.streaming = streaming
      entry.context = context
      entry.message = item
    }
  }
}

// WKWebView paints native selection across inter-row gaps. Paint only real ranges via CSS.highlights.
export function trackTimelineSelection(views, { highlightName = 'work-text', activeClass = 'timeline-selection' } = {}) {
  if (typeof window === 'undefined' || !window.Highlight || typeof CSS === 'undefined' ||
      !CSS.highlights || !CSS.supports('selector(::highlight(' + highlightName + '))')) {
    return () => {}
  }
  const onSelectionChange = () => {
    const selection = document.getSelection()
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null
    const active = !!range && views.some(view => view && range.intersectsNode(view))
    document.documentElement.classList.toggle(activeClass, active)
    if (active) CSS.highlights.set(highlightName, new Highlight(range))
    else CSS.highlights.delete(highlightName)
  }
  document.addEventListener('selectionchange', onSelectionChange)
  return () => {
    document.removeEventListener('selectionchange', onSelectionChange)
    CSS.highlights.delete(highlightName)
    document.documentElement.classList.remove(activeClass)
  }
}

export function syncContainerAvatarLayout(feed, messages, { edgePadding = 8 } = {}) {
  if (messages.hidden || !feed.clientWidth) return false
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

export function createScrollController({
  feed,
  messages,
  latestButton,
  threshold = DEFAULT_BOTTOM_THRESHOLD,
  isSelecting = () => false,
  getVisibleIndex = findFirstVisibleRowIndex,
} = {}) {
  let state = { bottom: true, scrollTop: 0, anchor: null }
  let restored = false

  const atBottom = () => isNearBottom(feed, threshold)
  const setLatestHidden = hidden => { if (latestButton) latestButton.hidden = hidden }

  function bind(nextState) {
    state = nextState || { bottom: true, scrollTop: 0, anchor: null }
    restored = false
  }

  function remember() {
    if (!state || !feed.clientHeight) return
    state.anchor = null
    state.scrollTop = feed.scrollTop
    state.bottom = atBottom()
    setLatestHidden(state.bottom)
  }

  // WebKit can emit scroll events after layout or switch. Only treat genuine offset changes as scrolling.
  function trackScroll() {
    if (restored && state && feed.scrollTop !== state.scrollTop) remember()
  }

  function capture(visible) {
    if (!restored || !state || !feed.clientHeight) return
    trackScroll()
    if (state.bottom || state.anchor || !visible?.length) return
    const viewport = feed.getBoundingClientRect()
    state.anchor = captureScrollAnchor(visible, i => messages.children[i].getBoundingClientRect(), viewport, getVisibleIndex)
  }

  function toEnd() {
    feed.scrollTop = feed.scrollHeight
    remember()
  }

  function restore(rows, { navigating = false } = {}) {
    if (!state || !feed.clientHeight) return
    restored = true
    if (navigating) return
    const row = state.anchor && rows.get(state.anchor.id)?.row
    if (row) {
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
      if (isSelecting()) { setLatestHidden(atBottom()); return }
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
    setRestored(value) { restored = Boolean(value) },
    atBottom,
    remember,
    trackScroll,
    capture,
    restore,
    toEnd,
  }
}
