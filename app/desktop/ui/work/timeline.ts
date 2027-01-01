import { drivers } from '../../work/drivers.ts'
import { currentLocale, t } from '../i18n.ts'
import { applyMessageAvatar as applySharedMessageAvatar, createStandardMessageRow } from '../conversation/row.ts'
import { createScrollController, defaultShouldUpdateRow, reconcileRows, syncContainerAvatarLayout, trackTimelineSelection } from '../conversation/timeline.ts'
import { mountMessage } from './markdown/message.tsx'
import { element, patch } from './elements.ts'
import { createTimelineMinimap } from './timeline-minimap.ts'
import { createAgentView } from './agents.ts'
import { responseRows, responseOpening, responseOpacity } from './algorithms/response.ts'
import { resolveAssistantCitationRange } from './algorithms/assistant-selection.ts'
import { selectionToolbar } from './selection-toolbar.ts'
import { activityRows } from './algorithms/activity.ts'
import { minimapViewport } from './algorithms/timeline-minimap.ts'
import { foldTurns } from './algorithms/turn-fold.ts'
import { forkRows } from './algorithms/fork-rows.ts'
import { resolveThreadAvatar } from './algorithms/agent-persona.ts'
import { resolveMessageSpeakers } from './algorithms/message-speaker.ts'
import { forkDivider } from './fork-divider.tsx'
import { createActivity, compactionRow, diffHeading, turnFoldRow, workingRow, thinkingRow } from './activity.ts'
import type {
  AgentMessage,
  AssistantMessage,
  DiffMessage,
  ForkHandoffRow,
  MessageSpeaker,
  MessageSpeakerContext,
  RevealReference,
  TimelineActions,
  TimelineAgentRead,
  TimelineController,
  TimelineHistory,
  TimelineLayout,
  TimelineMessage,
  TimelinePosition,
  TimelineRow,
  TimelineRowHandle,
  TimelineState,
  TimelineStepRead,
  TimelineThread,
  UserMessage,
} from './timeline-types.ts'

export { element, patch } from './elements.ts'
export type * from './timeline-types.ts'

// 审批、工具和差异保持独立的原生数据通道，Markdown 仅用于对话正文。
export const get = (id: string): HTMLElement | null => document.getElementById(id)

export const providerLabel: Record<string, string> = Object.fromEntries(
  Object.entries(drivers).map(([id, d]) => [id, ('label' in d ? d.label : undefined) || d.name]),
)

const STATUS_KEYS = new Set([
  'idle', 'starting', 'running', 'waiting', 'cancelling',
  'background', 'completed', 'failed', 'cancelled', 'unknown',
])

export const statusLabel: Readonly<Record<string, string | undefined>> = new Proxy<Record<string, string | undefined>>({}, {
  get(_target, prop) {
    return typeof prop === 'string' && STATUS_KEYS.has(prop) ? t('status.' + prop) : undefined
  },
})

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

const LIVE_STATUSES = new Set(['starting', 'running', 'cancelling'])

function ownerAvatarSrc(): string {
  return get('companion')?.querySelector('img')?.getAttribute('src') || ''
}

function applyMessageAvatar(row: HTMLElement, slot: HTMLElement, speaker: MessageSpeaker | null): void {
  applySharedMessageAvatar(row, slot, speaker, { getOwnerAvatarSrc: ownerAvatarSrc })
}

function createRow(
  message: TimelineRow,
  position: TimelinePosition,
  review: boolean,
  speaker: MessageSpeaker | null,
): TimelineRowHandle {
  if (message.role === 'fork' || message.role === 'fork-handoff') {
    const divider = forkDivider(position.responses.openThread)
    return {
      row: divider.row,
      dispose: divider.dispose,
      update(item) {
        if (item.role === 'fork' || item.role === 'fork-handoff') divider.update(item)
      },
    }
  }
  if (message.role === 'turn-fold') {
    const fold = turnFoldRow(message.id, position.toggleFold)
    applyMessageAvatar(fold.row, fold.avatarSlot, speaker)
    return {
      row: fold.row,
      hasAvatar: true,
      updateAvatar: next => applyMessageAvatar(fold.row, fold.avatarSlot, next),
      update: item => {
        if (item.role === 'turn-fold') fold.update(item)
      },
    }
  }
  if (message.role === 'agents') return position.agentCard(position)
  if (message.role === 'activity') {
    const activity = createActivity(position)
    return {
      row: activity.row,
      dispose: activity.dispose,
      update(item, streaming, context) {
        if (item.role === 'activity') activity.update(item, streaming, context)
      },
    }
  }
  if (message.role === 'compaction') {
    const compaction = compactionRow()
    return {
      row: compaction.row,
      update(item, streaming, context) {
        if (item.role === 'compaction') compaction.update(item, streaming, context)
      },
    }
  }
  if (message.role === 'working') {
    const working = workingRow()
    applyMessageAvatar(working.row, working.avatarSlot, speaker)
    return {
      row: working.row,
      hasAvatar: true,
      updateAvatar: next => applyMessageAvatar(working.row, working.avatarSlot, next),
      update(item, streaming, context) {
        if (item.role === 'working') working.update(item, streaming, context)
      },
      dispose: working.dispose,
    }
  }
  if (message.role === 'thinking') {
    const thinking = thinkingRow()
    return {
      row: thinking.row,
      update(item, streaming, context) {
        if (item.role === 'thinking') thinking.update(item, streaming, context)
      },
    }
  }

  if (message.role === 'diff') {
    const row = el('article', '', 'message')
    const details = el('details', '', 'change')
    const key = (review ? 'review:' : 'chat:') + message.id
    details.open = position.open.get(key) ?? (review || !message.compact)
    details.addEventListener('toggle', () => position.open.set(key, details.open))
    const summary = el('summary')
    const body = el('div')
    details.append(summary, body)
    row.append(details)
    return {
      row,
      update(item, _streaming, cwd) {
        if (item.role !== 'diff') return
        diffHeading(summary, item, cwd)
        const previous = body.firstElementChild
        const top = previous?.scrollTop ?? 0
        const left = previous?.scrollLeft ?? 0
        const next: HTMLElement = patch(item.text, cwd)
        body.replaceChildren(next)
        if (previous) {
          next.scrollTop = top
          next.scrollLeft = left
        }
      },
    }
  }

    const isPendingUser = message.role === 'user' && Boolean(message.pending)
  const created: TimelineRowHandle = createStandardMessageRow(message, {
    speaker,
    actions: isPendingUser ? { ...position.responses, correct: undefined } : position.responses,
    mount: mountMessage,
    getOwnerAvatarSrc: ownerAvatarSrc,
    getUserLabel: () => (position.item ? t('timeline.delegatedTask') : t('timeline.me')),
    getAssistantLabel: () => (position.item ? t('timeline.subagentReply') : t('timeline.assistantReply')),
    getSystemLabel: () => t('timeline.systemNotice'),
  })
  if (isPendingUser) {
    created.pending = true
    created.row.classList.add('is-pending')
    created.row.dataset.pending = 'true'
    created.row.dataset.pendingLabel = t('composer.sending')
    created.row.setAttribute('aria-busy', 'true')
    const baseUpdate = created.update
    created.update = (item, streaming, context) => {
      created.row.dataset.pendingLabel = t('composer.sending')
      baseUpdate(item, streaming, context)
    }
  }
  return created
}

function hasPending(row: TimelineRow | undefined): boolean {
  return Boolean(row && row.role === 'user' && row.pending)
}

function issueOf(row: TimelineRow | undefined): AssistantMessage['issue'] {
  return row?.role === 'assistant' ? row.issue : undefined
}

function sameForkHandoff(item: TimelineRow, last: TimelineRow | undefined): boolean {
  if (item.role !== 'fork-handoff') return false
  const prev = last?.role === 'fork-handoff' ? (last as ForkHandoffRow) : undefined
  return Boolean(
    item.from.label !== prev?.from.label ||
    item.to.label !== prev?.to.label ||
    item.from.name !== prev?.from.name ||
    item.to.name !== prev?.to.name,
  )
}

// 只更新变化的行。工作进程回放完整快照时，阅读位置、文本选区和折叠状态保持不变。
function reconcile(
  container: HTMLElement,
  entries: Map<string, TimelineRowHandle>,
  thread: { readonly id?: string; readonly status?: string } | null | undefined,
  messages: readonly TimelineRow[],
  position: TimelinePosition,
  review: boolean,
  cwd?: string,
  threadId = thread?.id,
): void {
  const locale = currentLocale()
  const live = Boolean(thread?.status && LIVE_STATUSES.has(thread.status))
  const threadAvatar = threadId ? resolveThreadAvatar(threadId) : ''
  const speakerContext: MessageSpeakerContext = position?.persona
    ? { persona: position.persona, threadAvatar }
    : { threadAvatar }
  const speakers = resolveMessageSpeakers(messages, speakerContext)
  reconcileRows(container, entries, messages, {
    speakers,
    live,
    context: cwd,
    locale,
    createRow: (item, speaker) => createRow(item, position, review, speaker),
    shouldRecreate: (entry, item, speaker) =>
      Boolean(entry.pending) !== hasPending(item) ||
      Boolean(entry.hasAvatar) !== (item.role === 'turn-fold' || item.role === 'working' || Boolean(speaker)),
    shouldUpdate: (entry, item, info) =>
      defaultShouldUpdateRow(entry, item, {
        streaming: info.streaming,
        locale: info.locale,
        context: info.context,
      }) ||
      hasPending(item) !== hasPending(info.last) ||
      item.role === 'activity' ||
      item.role === 'agents' ||
      issueOf(item)?.id !== issueOf(info.last)?.id ||
      issueOf(item)?.title !== issueOf(info.last)?.title ||
      sameForkHandoff(item, info.last),
    beforeUpdate: entryRow => position.toolbar?.beforeUpdate(entryRow),
  })
}

// Wait: fork divider types are exported via `export type * from './timeline-types.ts'`.

export function createTimeline(
  render: () => void,
  readStep: TimelineStepRead,
  readAgent: TimelineAgentRead,
  closeInspector: () => void,
  history: TimelineHistory,
  actions: TimelineActions,
): TimelineController {
  const feed = get('feed')!
  const messages = get('messages')!
  const changes = get('changes')!
  trackTimelineSelection([feed, get('agentFeed'), changes, get('attention')])
  const toolbar = selectionToolbar(feed, actions.cite, actions.publish)
  const minimap = createTimelineMinimap(get('timelineMinimap')!, feed, messages, history)
  const rows = new Map<string, TimelineRowHandle>()
  const reviewRows = new Map<string, TimelineRowHandle>()
  const positions = new Map<string, TimelinePosition>()
  const narrow = window.matchMedia('(max-width: 1040px)')
  const layoutsEl = get('layouts')!
  const buttons = Array.from(layoutsEl.querySelectorAll('button'))
  const latest = get('latest') as HTMLButtonElement
  const scroll = createScrollController({
    feed,
    messages,
    latestButton: latest,
    isSelecting: () => toolbar.selecting,
    getVisibleIndex: (count, rect, viewport) => minimapViewport(count, rect, viewport).start,
  })
  let current: string | undefined
  let position: TimelinePosition | undefined
  let cwd: string | undefined
  let visible: TimelineRow[] = []
  let lastLayout: TimelineLayout = 'inline'
  let lastFull = false
  let lastNarrow = false
  let lastPendingId: string | null = null

  const agents = createAgentView(
    readAgent,
    (agentFeed, view, items) => {
      const childPosition: TimelinePosition = {
        layout: 'inline',
        bottom: true,
        scrollTop: 0,
        reviewTop: 0,
        open: view.open,
        toggleFold,
        readStep,
        toolbar,
        agentCard: agents.card,
        responses: { ...actions, reveal },
        item: view.item,
        persona: view.persona,
      }
      reconcile(agentFeed, view.entries, view.item, activityRows(items, null, t('composer.sending'), t), childPosition, false, cwd, current)
    },
    providerLabel,
    () => {
      closeInspector()
      if (position && position.layout !== 'inline') {
        position.layout = 'inline'
        render()
      }
    },
  )

  const inMonitor = (): boolean => get('monitorPage')?.hidden === false
  function remember(): void {
    scroll.remember()
  }
  function trackScroll(): void {
    if (inMonitor()) return
    scroll.trackScroll()
  }
  function capture(): void {
    if (!position) return
    if (changes.clientHeight) position.reviewTop = changes.scrollTop
    scroll.capture(visible)
  }
  function restore(): void {
    if (!position || !feed.clientHeight) return
    scroll.restore(rows, { navigating: minimap.navigating() })
  }

  function toggleFold(id: string, button: HTMLButtonElement): void {
    if (!position) return
    const top = button.getBoundingClientRect().top
    position.open.set(id, !position.open.get(id))
    render()
    feed.scrollTop += button.getBoundingClientRect().top - top
    remember()
  }

  function choose(layout: TimelineLayout): void {
    if (!position || layoutsEl.hidden) return
    closeInspector()
    agents.close(false)
    position.layout = layout
    render()
  }

  let citation: AbortController | null = null
  let clearHighlight: (() => void) | null = null
  let conversation: TimelineThread | null | undefined

  async function reveal(reference: RevealReference): Promise<void> {
    const { messageId } = reference
    citation?.abort()
    clearHighlight?.()
    citation = new AbortController()
    const { signal } = citation
    if (
      !rows.has(messageId) &&
      conversation?.historyTruncated &&
      !conversation.messages?.some(m => m.id === messageId)
    ) {
      if (!(await history.loadThrough(messageId, signal)) || signal.aborted) return
    }
    if (!rows.has(messageId)) {
      // An older version may have kept a different reply outside the fold.
      const item = conversation?.messages?.find(m => m.id === messageId)
      if (!item || item.role !== 'assistant' || !position) return
      for (const row of visible) {
        if (row.role === 'turn-fold' && row.id.split('/')[1] === item.turnId) position.open.set(row.id, true)
      }
      render()
    }
    const row = rows.get(messageId)?.row
    const rawBody = row?.querySelector('.chat-markdown')
    if (!(rawBody instanceof HTMLElement) || !row) return
    const body: HTMLElement = rawBody
    const range = reference.version === 1 ? resolveAssistantCitationRange(body, reference) : responseOpening(body).range
    // A long answer can span many screens. Scroll nested code/table panes too.
    if (reference.version === 1 && range) {
      const start = range.startContainer
      for (let node = start.parentElement; node && node !== feed; node = node.parentElement) {
        if (node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight) continue
        const target = range.getClientRects()[0]
        const bounds = node.getBoundingClientRect()
        if (!target) break
        if (target.left < bounds.left || target.left >= bounds.right) node.scrollLeft += target.left - bounds.left
        if (target.top < bounds.top || target.bottom > bounds.bottom) node.scrollTop += target.top - bounds.top
      }
    }
    minimap.revealRow(reference.version === 1 && range ? range : row)
    if (CSS.highlights && window.Highlight && range && !range.collapsed) {
      CSS.highlights.set('fish-response', new Highlight(range))
    } else {
      body.classList.add('revealed-response')
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const start = performance.now()
    let frame = 0
    function pulse(now: number): void {
      const opacity = responseOpacity(now - start, reduced)
      if (!opacity || !body.isConnected) {
        clearHighlight?.()
        return
      }
      body.style.setProperty('--reply-opacity', opacity)
      frame = requestAnimationFrame(pulse)
    }
    clearHighlight = () => {
      cancelAnimationFrame(frame)
      CSS.highlights?.delete('fish-response')
      body.classList.remove('revealed-response')
      body.style.removeProperty('--reply-opacity')
      clearHighlight = null
    }
    frame = requestAnimationFrame(pulse)
  }

  async function revealTurn(turnId: string): Promise<boolean> {
    if (!turnId || !conversation) return false
    citation?.abort()
    clearHighlight?.()
    citation = new AbortController()
    const { signal } = citation
    const findTarget = (): TimelineMessage | null => {
      const list = Array.isArray(conversation?.messages) ? conversation.messages : []
      return list.findLast(m => m && m.turnId === turnId && m.role === 'assistant')
        || list.find(m => m && m.turnId === turnId && m.role === 'user')
        || list.find(m => m && m.turnId === turnId)
        || null
    }
    let item = findTarget()
    if (!item && conversation.historyTruncated && typeof history.loadThroughTurn === 'function') {
      await history.loadThroughTurn(turnId, signal)
      if (signal.aborted) return false
      item = findTarget()
    }
    if (!item) return false
    if (!rows.has(item.id) && position) {
      for (const row of visible) {
        if (row.role === 'turn-fold' && row.id.split('/')[1] === turnId) position.open.set(row.id, true)
      }
      render()
    }
    const row = rows.get(item.id)?.row || [...rows.values()].find(entry => entry.row?.dataset?.turnId === turnId)?.row
    if (!row) return false
    minimap.revealRow(row)
    row.classList.add('is-jump-highlight')
    const timer = setTimeout(() => {
      row.classList.remove('is-jump-highlight')
      clearHighlight = null
    }, 2200)
    clearHighlight = () => {
      clearTimeout(timer)
      row.classList.remove('is-jump-highlight')
      clearHighlight = null
    }
    return true
  }

  function syncAvatarLayout(): boolean {
    return syncContainerAvatarLayout(feed, messages, { edgePadding: 8 })
  }

  function resetMessages(): void {
    visible = []
    for (const entry of rows.values()) entry.dispose?.()
    rows.clear()
    messages.replaceChildren()
  }

  function show(
    thread: TimelineThread | null | undefined,
    state: TimelineState,
    directory?: string,
    forking?: string | null,
    canRetry?: boolean,
    layoutOnly = false,
    pendingMessage: UserMessage | null = null,
  ): void {
    if (layoutOnly && position && thread?.id === current && narrow.matches === lastNarrow) {
      conversation = thread
      cwd = directory
      agents.sync(thread)
      scroll.setRestored(false)
      if (!thread?.isDraft && !lastFull) {
        if (syncAvatarLayout()) minimap.refresh()
        restore()
      }
      if (lastLayout !== 'inline') changes.scrollTop = position.reviewTop
      return
    }
    const { threads } = state
    conversation = thread
    scroll.setRestored(false)
    cwd = directory
    agents.sync(thread)
    const next = thread?.id
    if (next !== current) {
      if (current) toolbar.dismiss()
      citation?.abort()
      clearHighlight?.()
      if (position) position.previousTail = visible.at(-1)?.id
      lastPendingId = null
      minimap.update([])
      current = next
      resetMessages()
      reviewRows.clear()
      changes.replaceChildren()
      if (current && !positions.has(current)) {
        positions.set(current, {
          layout: 'inline',
          bottom: true,
          scrollTop: 0,
          reviewTop: 0,
          open: new Map(),
          toggleFold,
          readStep,
          toolbar,
          agentCard: agents.card,
          responses: { ...actions, reveal },
        })
      }
      position = current ? positions.get(current) : undefined
      scroll.bind(position)
    }
    for (const id of positions.keys()) {
      if (id !== current && !threads.some(t => t.id === id)) positions.delete(id)
    }
    const baseItems: readonly TimelineMessage[] = thread?.messages || []
    const items: readonly TimelineMessage[] = pendingMessage ? [...baseItems, pendingMessage] : baseItems
    const diffs: DiffMessage[] = baseItems.filter((item): item is DiffMessage => item.role === 'diff')
    // 审批前也可以并排查看拟议改动。它们仅来自当前待决请求，不混入历史记录。
    if (thread?.status === 'waiting') {
      for (const request of thread.approvals || []) {
        if (request.detail?.startsWith('--- ')) {
          diffs.push({
            id: 'pending/' + request.id,
            role: 'diff',
            title: request.title,
            text: request.detail,
            status: 'pending',
          })
        }
      }
    }
    const isNarrow = narrow.matches
    const layout: TimelineLayout = diffs.length && position ? position.layout : 'inline'
    const full = layout === 'full' || (layout === 'split' && isNarrow)
    const newPending = Boolean(pendingMessage && pendingMessage.id !== lastPendingId)
    lastPendingId = pendingMessage?.id ?? null
    if (!full && newPending && position) {
      position.bottom = true
      position.anchor = null
    }
    lastLayout = layout
    lastFull = full
    lastNarrow = isNarrow
    layoutsEl.hidden = !diffs.length
    for (const button of buttons) {
      const active = button.dataset.layout === (full ? 'full' : layout)
      button.hidden = isNarrow && button.dataset.layout === 'split'
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', String(active))
    }
    get('review')!.hidden = layout === 'inline'
    get('conversation')!.hidden = full
    if (full) toolbar.dismiss()
    get('return')!.textContent = full
      ? (thread?.status === 'waiting' ? t('review.returnConfirm') : t('review.returnChat'))
      : t('review.collapse')
    get('empty')!.hidden = Boolean(items.length) || Boolean(thread?.historyTruncated)
    messages.hidden = !items.length
    if (full || (thread?.isDraft && !items.length)) minimap.update([])
    if (thread?.isDraft && !items.length) {
      latest.hidden = true
      if (rows.size) resetMessages()
    } else if (!full && position) {
      const folded = foldTurns(
        responseRows(activityRows(items, thread, t('composer.sending'), t), thread, forking, canRetry)
          .filter(item => layout === 'inline' || item.role !== 'diff'),
        thread?.completedTurns,
        position.open,
        t,
      )
      const issue = next ? state.issues?.find(entry => entry.threadIds.includes(next)) : undefined
      const completedTurns = thread?.completedTurns
      visible = forkRows(folded, thread, state).map(item =>
        issue &&
        item.role === 'assistant' &&
        (item.forkable ||
          (item.status !== 'continuation' &&
            item.turnId &&
            completedTurns &&
            Object.hasOwn(completedTurns, item.turnId)))
          ? { ...item, issue }
          : item,
      )
      reconcile(messages, rows, thread, visible, position, false, cwd)
      toolbar.syncPublication()
      const layoutChanged = syncAvatarLayout()
      restore()
      minimap.update(visible, thread)
      if (layoutChanged) minimap.refresh()
    }
    if (layout !== 'inline' && position) {
      reconcile(changes, reviewRows, thread, diffs, position, true)
      changes.scrollTop = position.reviewTop
    }
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      const layout = button.dataset.layout
      if (layout === 'inline' || layout === 'split' || layout === 'full') choose(layout)
    })
  }
  get('return')!.addEventListener('click', () => choose('inline'))
  function toEnd(): void {
    scroll.toEnd()
  }
  latest.addEventListener('click', toEnd)
  feed.addEventListener('scroll', trackScroll)
  function followLayout(): void {
    if (inMonitor()) return
    const layoutChanged = syncAvatarLayout()
    trackScroll()
    restore()
    if (layoutChanged) minimap.refresh()
  }
  const resize = new ResizeObserver(followLayout)
  resize.observe(feed)
  resize.observe(messages)
  feed.addEventListener('visualresize', event => {
    if (inMonitor() || !scroll.restored || !feed.clientHeight || !position) return
    const target = event.target instanceof Element ? event.target : null
    if (!target || position.previousTail === visible.at(-1)?.id || target.closest('.message') !== messages.lastElementChild) {
      followLayout()
      return
    }
    trackScroll()
    // Keep a newly published dashboard's header and controls visible, even for a tall page.
    if (position.bottom) {
      const delta = target.getBoundingClientRect().top - feed.getBoundingClientRect().top
      if (delta > 0) feed.scrollTop += delta
    }
    remember()
  })
  // Local images and diagrams may finish laying out after the last text event.
  feed.addEventListener('load', event => {
    if (event.target instanceof Element && event.target.matches('.chat-markdown img, .viewed-images img')) {
      followLayout()
    }
  }, true)
  narrow.addEventListener('change', () => render())
  document.addEventListener('keydown', event => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      (event.target instanceof Element && event.target.matches('input, textarea, select, [contenteditable]')) ||
      document.body.classList.contains('show-nav')
    ) {
      return
    }
    if (document.querySelector('dialog[open]') || !get('issuePage')?.hidden || inMonitor()) return
    if (/^[123]$/.test(event.key)) {
      const layout = buttons[Number(event.key) - 1]?.dataset.layout
      if (layout === 'inline' || layout === 'split' || layout === 'full') choose(layout)
    }
    if (event.key === 'Escape' && !get('agentPane')?.hidden) {
      agents.close()
      return
    }
    if (event.key === 'Escape' && !get('review')?.hidden) choose('inline')
  })
  return { capture, show, reveal, revealTurn, openAgent: agents.open, dismissSelection: toolbar.dismiss }
}
