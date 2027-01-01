import { currentLocale, t } from '../i18n.ts'
import { showComputer } from './computer.ts'
import { createViewedImages } from './viewed-images.tsx'
import { imagePath } from './algorithms/viewed-images.ts'
import { mountMessage } from './markdown/message.tsx'
import { element, patch, workFileLink } from './elements.ts'
import { diffSummary, formatDuration, groupLabel, liveStepLabel, workingTime } from './algorithms/activity.ts'
import { displayStepTitle } from './algorithms/work-copy.ts'
import type {
  ActivityRow,
  CompactionRow,
  DiffMessage,
  StepMessage,
  ThinkingRow,
  TimelinePosition,
  TimelineRowHandle,
  TurnFoldRow,
  WorkingRow,
} from './timeline-types.ts'

// Local paths only. Tool names, output and file paths never become markup.
const ICON_PATHS: Readonly<Record<string, string>> = {
  computer: 'M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM12 18v3m-4 0h8',
  compaction: 'M3 9h6V3M21 15h-6v6M9 9 3 3m12 12 6 6',
  command: 'M4 5.5 10.5 12 4 18.5M12 19h8',
  eye: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  read: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5M9 12h6m-6 4h5',
  list: 'M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
  search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM16 16l5 5',
  edit: 'm4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1Zm10-10 4 4M13 20h8',
  reasoning: 'M9 17v-1a7 7 0 1 1 6 0v1zm1 4h4M12 17v-5l2-2m-2 2-2-2',
  plan: 'm3 6 1.5 1.5L7.5 4M11 6h10M3 12l1.5 1.5L7.5 10M11 12h10M4 18h2m5 0h10',
  mcp: 'M7 8.5 13 2.5a3.5 3.5 0 0 1 5 5l-7 7M4 12l7-7a3.5 3.5 0 0 1 5 5l-6 6a1 1 0 0 0 0 1.5l4 4M17 10l1-1a3 3 0 0 1 4 4l-6 6',
  agent: 'M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM2.5 20a7 6 0 0 1 14 0M16 5a3.5 3.5 0 0 1 0 6.5M17.5 14a6 6 0 0 1 4 5.7',
  web: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z',
  tool: 'M14 6a6 6 0 0 0-7 7l-4 4a2.8 2.8 0 0 0 4 4l4-4a6 6 0 0 0 7-7l-4 4-4-4 4-4Z',
  group: 'm2 8 10-5 10 5-10 5Zm1 4 9 5 9-5M3 16l9 5 9-5',
  diff: 'M4 4h16v16H4ZM8 9h8m-4-3v6m-4 4h8',
  check: 'M20 6 9 17l-5-5',
  error: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v6m0 3v.3',
  arrow: 'm9 6 6 6-6 6',
  pending: 'M12 3h.1M16.5 4.2l1.9 1.4M20.5 9l.4 2.2M20.3 15.4 19 17.6M15.5 20.3l-2.2.6M9 20.5l-2-1.1M4.2 16.5 3.3 14M3.3 9.8l1-2.4M7.3 4.3l1.9-.9',
  active: 'M21 12a9 9 0 1 1-9-9',
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

export function icon(kind: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'work-glyph ' + kind)
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', Object.hasOwn(ICON_PATHS, kind) ? ICON_PATHS[kind]! : ICON_PATHS.tool!)
  svg.append(path)
  return svg
}

function counts(target: Element, { added, removed }: { readonly added: number; readonly removed: number }): void {
  if (added || removed) {
    target.append(el('span', '+' + added, 'stat plus'), el('span', '−' + removed, 'stat minus'))
  }
}

export interface TurnFoldRowHandle extends TimelineRowHandle<TurnFoldRow> {
  readonly avatarSlot: HTMLSpanElement
}

export function turnFoldRow(
  id: string,
  toggleFold: (id: string, button: HTMLButtonElement) => void,
): TurnFoldRowHandle {
  const row = el('div', '', 'message turn-fold')
  const avatarSlot = el('span', '', 'msg-avatar')
  avatarSlot.setAttribute('aria-hidden', 'true')
  const main = el('div', '', 'turn-fold-main')
  const button = el('button', '', 'turn-fold-toggle')
  const label = el('span')
  button.type = 'button'
  button.append(label, icon('arrow'))
  button.addEventListener('click', () => toggleFold(id, button))
  main.append(button)
  row.append(avatarSlot, main)
  return {
    row,
    avatarSlot,
    update(item) {
      label.textContent = item.text
      button.setAttribute('aria-expanded', String(item.expanded))
    },
  }
}

export function compactionRow(): TimelineRowHandle<CompactionRow> {
  const row = el('article', '', 'message compaction')
  const label = el('span')
  label.setAttribute('role', 'status')
  const body = el('details')
  const summary = el('summary')
  const text = el('div')
  body.append(summary, text)
  row.append(icon('compaction'), label, body)
  return {
    row,
    update(item) {
      row.dataset.status = item.status ?? ''
      let heading =
        item.status === 'running'
          ? t('activity.compaction.running')
          : item.status === 'completed'
            ? t('activity.compaction.completed')
            : item.status === 'cancelled'
              ? t('activity.compaction.cancelled')
              : t('activity.compaction.failed')
      if (item.kind === 'compaction' && item.status === 'completed' && item.summary) {
        heading += ' ' + item.summary
      }
      label.textContent = heading
      summary.textContent = item.status === 'failed' ? t('activity.viewDetails') : t('activity.viewSummary')
      body.hidden = !item.text
      text.textContent = item.text || ''
    },
  }
}

export interface WorkingRowHandle extends TimelineRowHandle<WorkingRow> {
  readonly avatarSlot: HTMLSpanElement
  dispose(): void
}

export function workingRow(): WorkingRowHandle {
  const row = el('div', '', 'message work-timer')
  const avatarSlot = el('span', '', 'msg-avatar')
  avatarSlot.setAttribute('aria-hidden', 'true')
  const main = el('div', '', 'work-timer-main')
  const label = el('span', '', 'work-timer-text')
  row.setAttribute('role', 'timer')
  main.append(label)
  row.append(avatarSlot, main)
  let timer: ReturnType<typeof setTimeout> | undefined
  const dispose = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    row,
    avatarSlot,
    dispose,
    update({ startedAt, text }) {
      dispose()
      function tick(): void {
        const value = workingTime(startedAt, Date.now(), t)
        label.textContent = text || value.text
        if (!text && value.next) timer = setTimeout(tick, value.next)
      }
      tick()
    },
  }
}

export function thinkingRow(): TimelineRowHandle<ThinkingRow> {
  const row = el('div', '', 'message activity work-line')
  const label = el('span')
  row.dataset.status = 'running'
  row.setAttribute('role', 'status')
  row.append(icon('active'), label)
  return {
    row,
    update({ text }) {
      label.textContent = text
    },
  }
}

export function diffHeading(summary: Element, item: DiffMessage, cwd?: string): void {
  const stats = diffSummary(item.text)
  const paths = stats.paths
  const pending = item.status === 'pending'
  const fallbackLabel = !paths.length
    ? t('activity.fileChanges')
    : paths.length === 1
      ? paths[0]!
      : t('activity.filesChanged', { count: paths.length })
  const label = pending
    ? t('review.pendingPrefix', { title: item.title || fallbackLabel })
    : !paths.length
      ? item.title || t('activity.fileChanges')
      : fallbackLabel
  const file = el('span', label, 'work-subject')
  if (!pending && paths.length === 1) file.replaceChildren(workFileLink(label, cwd))
  file.title = paths.join('\n') || label
  summary.replaceChildren(icon('diff'), file)
  counts(summary, stats)
  summary.append(icon('arrow'))
}

const TASK_LABEL_KEYS: Readonly<Record<'current' | 'done' | 'todo', string>> = {
  current: 'activity.task.current',
  done: 'status.completed',
  todo: 'activity.task.todo',
}

function checklist(text: string): HTMLDivElement {
  const plan = el('div', '', 'work-plan')
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const match = /^\s*[-*] \[([ xX>])\]\s+(.+)/.exec(line)
    if (!match) {
      plan.append(el('div', line))
      continue
    }
    const state = match[1] === '>' ? 'current' : match[1] === ' ' ? 'todo' : 'done'
    const row = el('div', '', 'task ' + state)
    const mark = el('span', '', 'task-mark')
    mark.setAttribute('role', 'img')
    mark.setAttribute('aria-label', t(TASK_LABEL_KEYS[state]))
    if (state === 'done') mark.append(icon('check'))
    row.append(mark, el('span', match[2]!))
    plan.append(row)
  }
  return plan
}

function outputPanel(item: StepMessage, text: string, cwd?: string): HTMLElement {
  if (item.kind === 'plan') return checklist(text)
  if (item.kind === 'edit' && /^(--- |diff --git )/.test(text)) return patch(text, cwd)
  const panel = el('pre', '', 'work-output')
  panel.tabIndex = 0
  if (item.kind === 'command' && item.summary) {
    panel.append(el('code', item.summary, 'command-input'))
  }
  if (text) panel.append(el('samp', text))
  else if (item.kind === 'command') {
    panel.append(el('span', item.status === 'running' ? t('activity.waitingCommandOutput') : t('activity.noOutput'), 'work-muted'))
  }
  return panel
}

function stepLabel(line: HTMLElement, item: StepMessage, expandable: boolean, cwd?: string): void {
  const { kind = 'tool', title, summary, status, exitCode, durationMs } = item
  const live = status === 'running'
  const failed = status === 'failed'
  line.dataset.status = status || ''
  const image = kind === 'read' ? imagePath(item) : undefined
  line.replaceChildren(icon(image ? 'eye' : kind))
  const label = el('span', '', 'work-label')
  const subject = image || (summary && summary !== title ? summary : '')
  const localizedTitle = displayStepTitle(item, t)
  const action = image && !failed ? t(live ? 'activity.action.read' : 'activity.action.readDone') : localizedTitle
  if (kind !== 'reasoning' || !subject) label.append(el('span', action || t('activity.toolStep'), 'work-action'))
  if (subject) {
    const text = el('span', subject, 'work-subject')
    if (kind === 'edit' || kind === 'read' || kind === 'list') {
      text.replaceChildren()
      const files = image ? [image] : subject.split('、')
      files.forEach((path, i) => {
        if (i) text.append(t('composer.listSeparator'))
        text.append(workFileLink(path, cwd))
      })
    }
    label.append(text)
  }
  const time = item.startedAt ? new Date(item.startedAt).toLocaleTimeString(currentLocale(), { hour12: false }) : ''
  label.title = [time, localizedTitle, subject].filter(Boolean).join('  ')
  line.append(label)
  if (kind === 'computer') showComputer(item, line.firstElementChild, label.firstElementChild)
  if (kind === 'edit' && item.text) counts(line, diffSummary(item.text))
  if (live) line.append(icon('active'), el('span', t('status.running'), 'work-state'))
  if (failed) line.append(icon('error'), el('span', exitCode ? t('details.exitCode', { code: exitCode }) : t('status.failed'), 'work-state'))
  if (!live && !failed && exitCode != null) {
    line.append(el('span', t('details.exitCode', { code: exitCode }), exitCode ? 'work-error' : 'work-exit'))
  }
  if (durationMs != null && durationMs > 0) line.append(el('span', formatDuration(durationMs, t), 'work-time'))
  if (expandable) line.append(icon('arrow'))
  else if (!live && !subject) line.append(el('span', t('activity.noDetails'), 'work-muted'))
}

function sameStep(a: StepMessage, b: StepMessage): boolean {
  return (
    a.status === b.status &&
    a.provider === b.provider &&
    a.title === b.title &&
    a.summary === b.summary &&
    a.viewedImagePath === b.viewedImagePath &&
    a.appId === b.appId &&
    a.text === b.text &&
    a.kind === b.kind &&
    a.exitCode === b.exitCode &&
    a.durationMs === b.durationMs
  )
}

interface MountedProse {
  update(message: { text: string }, streaming: boolean, cwd?: string): void
  dispose(): void
}

interface StepEntry {
  readonly node: HTMLElement
  readonly expandable: boolean
  updateBody(): void
  dispose(): void
  update(next: StepMessage, directory?: string): void
}

function createStep(
  item: StepMessage,
  position: Pick<TimelinePosition, 'open' | 'readStep'>,
  expandable: boolean,
): StepEntry {
  const key = 'step:' + item.id
  const node = expandable ? el('details', '', 'step') : el('div', '', 'step')
  const line = expandable ? el('summary', '', 'work-line') : el('div', '', 'work-line')
  const body = el('div', '', 'work-detail')
  node.append(line)
  let current: StepMessage = item
  let hasRendered = false
  let loaded: string | undefined
  let prose: MountedProse | null = null
  let cwd: string | undefined
  let loading = false
  let loadFailed = false
  let renderedLocale = ''
  function updateBody(): void {
    if (!node.isConnected || !(node instanceof HTMLDetailsElement) || !node.open || node.closest('[hidden]')) return
    const text = current.text ?? loaded
    if (text == null) {
      if (loading) {
        const loadingText = t('activity.loadingOutput')
        if (body.firstElementChild?.textContent !== loadingText) body.replaceChildren(el('span', loadingText, 'work-muted'))
        return
      }
      if (loadFailed) {
        const errorText = t('activity.loadOutputFailed')
        if (body.firstElementChild?.textContent !== errorText) body.replaceChildren(el('span', errorText, 'work-muted'))
        return
      }
      loading = true
      body.replaceChildren(el('span', t('activity.loadingOutput'), 'work-muted'))
      void position.readStep(current.id).then(value => {
        loading = false
        if (value === null) {
          loadFailed = true
          body.replaceChildren(el('span', t('activity.loadOutputFailed'), 'work-muted'))
        } else {
          loadFailed = false
          loaded = value
          updateBody()
        }
      })
      return
    }
    const previous = body.firstElementChild
    const top = previous?.scrollTop ?? 0
    const left = previous?.scrollLeft ?? 0
    const follow = Boolean(previous && previous.scrollHeight - top - previous.clientHeight <= 4)
    const rich = current.kind === 'reasoning' || (current.kind === 'plan' && !/^\s*[-*] \[[ xX>]\] /m.test(text))
    const next = rich && prose && previous instanceof HTMLElement
      ? previous
      : rich
        ? el('div', '', 'work-prose')
        : outputPanel(current, text, cwd)
    if (previous !== next) {
      prose?.dispose()
      prose = null
      body.replaceChildren(next)
    }
    if (rich) {
      prose ??= mountMessage(next, { lineBreaks: true })
      prose!.update({ text: text || t('activity.noStepBody') }, current.status === 'running', cwd)
    }
    next.scrollLeft = left
    next.scrollTop = follow ? next.scrollHeight : top
  }
  if (expandable && node instanceof HTMLDetailsElement) {
    node.append(body)
    node.open = position.open.get(key) ?? (item.kind === 'plan' && item.status === 'running')
    line.addEventListener('click', event => {
      event.preventDefault()
      if (event.target instanceof Element && event.target.closest('a')) return
      node.open = !node.open
      position.open.set(key, node.open)
      if (node.open) {
        loadFailed = false
        updateBody()
      }
    })
  }
  return {
    node,
    expandable,
    updateBody,
    dispose: () => prose?.dispose(),
    update(next, directory) {
      const locale = currentLocale()
      if (hasRendered && cwd === directory && renderedLocale === locale && sameStep(current, next)) return
      hasRendered = true
      renderedLocale = locale
      current = next
      cwd = directory
      node.dataset.kind = next.kind || 'tool'
      stepLabel(line, next, expandable, cwd)
      updateBody()
    },
  }
}

export function createActivity(
  position: Pick<TimelinePosition, 'open' | 'readStep'>,
): TimelineRowHandle<ActivityRow> {
  const row = el('article', '', 'message activity')
  const toggle = el('button', '', 'work-line work-toggle')
  toggle.type = 'button'
  const previewLine = el('span', '', 'work-preview')
  const previewText = el('span')
  previewLine.append(icon('reasoning'), previewText)
  const statusLine = el('span', '', 'work-progress')
  toggle.append(previewLine, statusLine)
  const list = el('div', '', 'work-list')
  row.append(toggle, list)
  const gallery = createViewedImages(row)
  const children = new Map<string, StepEntry>()
  let groupKey = ''
  function expand(open: boolean): void {
    toggle.setAttribute('aria-expanded', String(open))
    list.hidden = !open
  }
  toggle.addEventListener('click', () => {
    const open = Boolean(list.hidden)
    position.open.set(groupKey, open)
    expand(open)
    if (open) for (const entry of children.values()) entry.updateBody()
  })
  return {
    row,
    dispose() {
      gallery.dispose()
      for (const child of children.values()) child.dispose()
    },
    update({ id, steps, preview, live: active }, _streaming, cwd) {
      gallery.update(steps, cwd)
      groupKey = 'group:' + id
      const grouped = Boolean(active) || steps.length > 1
      toggle.hidden = !grouped
      row.classList.toggle('grouped', grouped)
      if (grouped) {
        const locale = currentLocale()
        previewLine.hidden = !preview
        if (previewText.textContent !== (preview || '')) previewText.textContent = preview || ''
        if (active) {
          const activeKind = active.kind || 'tool'
          const image = activeKind === 'read' ? imagePath(active) : undefined
          const title = [displayStepTitle(active, t), image || active.summary].filter(Boolean).join(' ')
          if (
            toggle.dataset.status !== 'live' ||
            statusLine.title !== title ||
            statusLine.dataset.kind !== activeKind ||
            statusLine.dataset.appId !== (active.appId || '') ||
            statusLine.dataset.state !== (active.status || '') ||
            statusLine.dataset.locale !== locale
          ) {
            const { action, subject } = liveStepLabel(active, t)
            toggle.dataset.status = 'live'
            statusLine.dataset.kind = activeKind
            statusLine.dataset.appId = active.appId || ''
            statusLine.dataset.state = active.status || ''
            statusLine.dataset.locale = locale
            statusLine.title = title
            statusLine.replaceChildren(icon(image ? 'eye' : activeKind), el('span', action, 'work-action'))
            if (activeKind === 'computer') showComputer(active, statusLine.firstElementChild, statusLine.lastElementChild)
            if (subject) statusLine.append(el('span', subject, 'work-subject'))
          }
        } else {
          const live = steps.findLast(item => item.status === 'running')
          statusLine.removeAttribute('title')
          const label = live ? [displayStepTitle(live, t), live.summary].filter(Boolean).join('  ') : groupLabel(steps, t)
          const source = live ?? steps.find(step => step.kind === 'computer')
          const sourceKey = source?.kind === 'computer' ? source.appId || source.title || '' : ''
          const status = live ? 'running' : 'completed'
          const count = t(steps.length === 1 ? 'activity.stepCountOne' : 'activity.stepCount', { count: steps.length })
          if (
            toggle.dataset.status !== status ||
            statusLine.dataset.source !== sourceKey ||
            statusLine.dataset.locale !== locale ||
            toggle.querySelector('.work-subject')?.getAttribute('title') !== label ||
            toggle.querySelector('.work-time')?.textContent !== count
          ) {
            const subject = el('span', label, 'work-subject')
            subject.title = label
            toggle.dataset.status = status
            statusLine.dataset.source = sourceKey
            statusLine.dataset.locale = locale
            statusLine.replaceChildren(icon(source?.kind || 'group'), subject)
            if (sourceKey && source) showComputer(source, statusLine.firstElementChild)
            if (live) statusLine.append(icon('active'))
            statusLine.append(el('span', count, 'work-time'), icon('arrow'))
          }
        }
        expand(position.open.get(groupKey) ?? steps.some(step => position.open.get('step:' + step.id)))
      } else {
        list.hidden = false
      }
      let cursor = list.firstChild
      const ids = new Set<string>()
      for (const item of steps) {
        ids.add(item.id)
        let entry = children.get(item.id)
        const canExpand = item.text === null || Boolean(item.text) || (item.kind === 'command' && Boolean(item.summary))
        if (!entry || entry.expandable !== canExpand) {
          if (entry?.node === cursor) cursor = cursor.nextSibling
          entry?.dispose()
          entry?.node.remove()
          entry = createStep(item, position, canExpand)
          children.set(item.id, entry)
        }
        if (entry.node !== cursor) list.insertBefore(entry.node, cursor)
        cursor = entry.node.nextSibling
        entry.update(!grouped && preview ? { ...item, summary: preview } : item, cwd)
      }
      for (const [stepId, child] of children) {
        if (ids.has(stepId)) continue
        child.dispose()
        child.node.remove()
        children.delete(stepId)
      }
    },
  }
}
