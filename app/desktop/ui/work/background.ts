import { t } from '../i18n.ts'
import { dismissOnBackdrop, showDialog } from '../dialog.ts'
import { element } from './elements.ts'
import { icon } from './activity.ts'
import { duration } from './algorithms/turn-fold.ts'
import { presentBackground } from './algorithms/background.ts'
import type {
  AgentMessage,
  BackgroundTask,
  BackgroundViewController,
  BackgroundViewInput,
  BackgroundWorkspace,
  PresentedBackground,
  StepMessage,
  TimelineController,
  TimelineThread,
} from './timeline-types.ts'

interface BackgroundCardEntry {
  readonly section: HTMLElement
  readonly name: HTMLElement
  readonly status: HTMLSpanElement
  readonly body: HTMLPreElement
  command?: HTMLPreElement
  openButton?: HTMLButtonElement
  version?: number
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

// The footer is inside the scrollable timeline, alongside the messages.
// Never replace the open dialog or its output nodes on every stream tick.
export function createBackgroundView(
  workspace: BackgroundWorkspace,
  timeline: Pick<TimelineController, 'openAgent'>,
): BackgroundViewController {
  const line = document.getElementById('threadNow')!
  const title = document.getElementById('backgroundTitle')!
  const time = document.getElementById('backgroundElapsed')!
  const details = document.getElementById('backgroundDetails') as HTMLButtonElement
  const stop = document.getElementById('stopBackground') as HTMLButtonElement
  const dialog = document.getElementById('backgroundDialog') as HTMLDialogElement
  const list = dialog.querySelector('.background-list') as HTMLElement
  const cards = new Map<string, BackgroundCardEntry>()
  const glyph = el('span', '', 'now-icon')
  line.prepend(glyph)
  let thread: TimelineThread | null | undefined
  let shown: PresentedBackground | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  function tick(): void {
    if (shown?.startedAt) time.textContent = duration(Math.max(1000, Date.now() - shown.startedAt), t)
  }

  function card(task: BackgroundTask): BackgroundCardEntry {
    const section = el('section')
    const heading = el('div')
    const status = el('span')
    const name = el('strong')
    const body = el('pre')
    const agent = task.kind === 'subagent'
    heading.append(icon(agent ? 'agent' : 'command'), name, status)
    section.append(heading, body)
    const entry: BackgroundCardEntry = { section, name, status, body }
    if (task.kind === 'command') {
      entry.command = el('pre', '', 'background-command')
      section.insertBefore(entry.command, body)
    }
    if (agent) {
      const button = el('button', t('background.openSubagent'), 'cf-btn is-ghost is-sm')
      button.onclick = () => {
        if (!thread) return
        const found = thread.messages?.find(m => m.id === task.id)
        const current: AgentMessage = found?.role === 'agent'
          ? found
          : {
              id: task.id,
              role: 'agent',
              title: task.label,
              provider: thread.provider?.split('.')[0],
              status: 'running',
              agentRevision: task.updatedAt,
            }
        dialog.close()
        timeline.openAgent(details, current)
      }
      entry.openButton = button
      section.append(button)
    }
    return entry
  }

  function output(entry: BackgroundCardEntry, text: string | null | undefined): void {
    const { body } = entry
    const next = text || ''
    if (body.textContent === next) return
    const follow = body.scrollTop + body.clientHeight >= body.scrollHeight - 4
    body.hidden = !next
    body.textContent = next
    if (follow) body.scrollTop = body.scrollHeight
  }

  function refresh(): void {
    if (!dialog.open || !shown) return
    const visibleIds = new Set(shown.rows.map(task => task.id))
    for (const [id, entry] of cards) {
      if (visibleIds.has(id)) continue
      cards.delete(id)
      entry.section.remove()
    }
    shown.rows.forEach((task, index) => {
      const found = thread?.messages?.find(m => m.id === task.id)
      const item: StepMessage | AgentMessage | undefined =
        found && (found.role === 'step' || found.role === 'agent') ? found : undefined
      const entry = cards.get(task.id) ?? card(task)
      cards.set(task.id, entry)
      if (list.children[index] !== entry.section) list.insertBefore(entry.section, list.children[index] || null)
      const command = item?.summary || task.label || ''
      const name = entry.command ? t('background.kind.command') : command
      if (entry.command && command !== entry.command.textContent) entry.command.textContent = command
      if (name !== entry.name.textContent) entry.name.textContent = name
      const baseStatus = task.awaited || task.kind === 'subagent' || task.kind === 'background_task'
        ? t('status.waitingBg')
        : t('details.running')
      entry.status.textContent = task.kind === 'command' && task.progress ? `${baseStatus} · ${task.progress}` : baseStatus
      if (entry.openButton) entry.openButton.textContent = t('background.openSubagent')
      if (task.kind === 'subagent') output(entry, task.progress)
      else if (item?.role === 'step' && item.text != null) output(entry, item.text)
      else if (entry.version !== task.updatedAt) {
        entry.version = task.updatedAt
        void workspace.readStep(task.id).then(text => {
          if (entry.version === task.updatedAt && cards.get(task.id) === entry) output(entry, text)
        })
      }
    })
  }

  dismissOnBackdrop(dialog)
  details.onclick = () => {
    showDialog(dialog, details)
    refresh()
  }
  const closeButton = dialog.querySelector('header button') as HTMLButtonElement | null
  if (closeButton) closeButton.onclick = () => dialog.close()
  dialog.addEventListener('close', () => {
    cards.clear()
    list.replaceChildren()
  })
  stop.onclick = () => {
    if (!thread) return
    workspace.action(thread.backgroundHolding ? 'cancel' : 'stopBackground', {
      threadId: thread.id,
      turnId: thread.turnId,
    })
  }

  return {
    sync(view: BackgroundViewInput) {
      shown = presentBackground(view.thread, t)
      if ((!shown || thread?.id !== view.thread?.id) && dialog.open) dialog.close()
      thread = view.thread
      line.hidden = !shown
      if (!shown?.startedAt) {
        if (timer !== null) clearInterval(timer)
        timer = null
      }
      if (!shown) return
      if (glyph.dataset.command !== String(shown.command)) {
        glyph.dataset.command = String(shown.command)
        glyph.replaceChildren(icon(shown.command ? 'command' : 'pending'))
      }
      const full = [shown.title, shown.description].filter(Boolean).join('  ')
      const command = shown.rows.length === 1 && shown.rows[0]!.kind === 'command' ? shown.rows[0]!.label || '' : ''
      if (title.title !== full || Boolean(title.querySelector('code')) !== Boolean(command)) {
        title.title = full
        if (command && shown.title.endsWith(command)) title.replaceChildren(shown.title.slice(0, -command.length), el('code', command))
        else title.replaceChildren(shown.title)
        if (shown.description) title.append(el('span', '  ' + shown.description))
      }
      time.hidden = !shown.startedAt
      if (shown.startedAt) {
        tick()
        timer ??= setInterval(tick, 1000)
      }
      const stopping = Boolean(thread?.backgroundStopping || thread?.status === 'cancelling')
      stop.disabled = !view.ready || Boolean(view.busy) || (Boolean(view.running) && !thread?.backgroundHolding) || stopping
      stop.textContent = stopping ? t('background.stopping') : t('background.stop')
      refresh()
    },
  }
}
