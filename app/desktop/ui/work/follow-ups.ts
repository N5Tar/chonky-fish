import { draftSummary } from '../../work/algorithms/composer.ts'
import { requiresNewTurn } from '../../work/algorithms/follow-up.ts'
import { currentLocale, t } from '../i18n.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'
import { isSpellDraft } from './composer-menu.ts'
import { element } from './elements.ts'

type FollowUpActionMode = 'update' | 'send' | 'steer' | 'queue'
type FollowUpIconName = FollowUpActionMode | 'edit' | 'remove'

export interface FollowUpItem {
  readonly id: string
  readonly text: string
  readonly state: string
  readonly receipt?: string
  readonly savedDraft?: string | null
}

export interface PendingFollowUpView {
  readonly id: string
  readonly text: string
  readonly mode?: string
}

export interface FollowUpsView {
  readonly thread?: {
    readonly id?: string
    readonly status?: string
    readonly isDraft?: boolean
    readonly canSteer?: boolean
    readonly followUps?: readonly FollowUpItem[]
  } | null
  readonly draft: string
  readonly editorDraft?: string
  readonly ready: boolean
  readonly busy: boolean
  readonly state: {
    readonly followUpMode?: string
  }
  readonly running: boolean
  readonly canSend: boolean
  readonly editing?: FollowUpItem | null
  readonly pendingFollowUp?: PendingFollowUpView | null
}

export interface FollowUpsWorkspace {
  view(): FollowUpsView
  action(type: 'manageFollowUp', value: { readonly id: string; readonly action: 'update' | 'discard' | 'promote' | 'edit' | 'remove' }): void
  action(type: 'followUp', value: 'steer' | 'queue'): void
  action(type: 'startTurn'): void
}

export interface FollowUpControls {
  render(view: FollowUpsView): void
  submit(alternate?: boolean): void
}

const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const icons: Record<FollowUpIconName, string> = {
  update: 'm4 12 5 5L20 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  steer: 'm15 14 5-5-5-5M4 20v-7a4 4 0 0 1 4-4h12',
  queue: 'M3 6h14M3 12h9M3 18h9M16 16h6m-3-3v6',
  edit: 'm15 5 4 4M4 20l5-1L21 7a3 3 0 0 0-4-4L5 15Z',
  remove: 'M6 6l12 12M18 6 6 18',
}
const actionKeys: Record<FollowUpActionMode, string> = {
  update: 'composer.updateQueued',
  send: 'composer.send',
  steer: 'composer.steer',
  queue: 'composer.queue',
}
const actionName = (action: FollowUpActionMode): string => t(actionKeys[action])
const stateLabel = (state: string): string => t('followUp.' + state)

function mode({ state, thread, draft, running, editing }: FollowUpsView, alternate: boolean): FollowUpActionMode {
  if (editing) return 'update'
  if (!running) return 'send'
  if (thread?.canSteer === false || requiresNewTurn(draft)) return 'queue'
  return (state.followUpMode === 'queue') !== alternate ? 'queue' : 'steer'
}

export function createFollowUpControls(
  workspace: FollowUpsWorkspace,
  composing: () => boolean,
  refresh: (view: FollowUpsView) => void,
  selection: () => { readonly start: number; readonly end: number },
): FollowUpControls {
  const editor = get<HTMLTextAreaElement>('draft')
  const send = get<HTMLButtonElement>('send')
  const panel = get<HTMLElement>('followUps')
  let modifier = false
  let previous = ''

  function submit(alternate = false): void {
    const view = workspace.view()
    if (composing()) return
    if (!view.editing && isSpellDraft(view.editorDraft ?? view.draft)) return
    if (!view.canSend) return
    if (view.editing) workspace.action('manageFollowUp', { id: view.editing.id, action: 'update' })
    else if (view.running) {
      const nextMode = mode(view, alternate)
      workspace.action('followUp', nextMode === 'queue' ? 'queue' : 'steer')
    } else workspace.action('startTurn')
  }

  function render(view: FollowUpsView): void {
    const { thread, draft, ready, busy, state, running, canSend, editing } = view
    const active = running && Boolean(state.followUpMode) && thread?.status !== 'cancelling'
    const spell = !editing && ready && isSpellDraft(draft)
    const primary = mode(view, false)
    const alternate = mode(view, true)
    const action = modifier ? alternate : primary
    send.hidden = !editing && !spell && running && (!active || !draft.trim())
    send.disabled = !(canSend || (spell && !busy)) || composing()
    if (send.dataset.action !== action) {
      send.dataset.action = action
      send.querySelector('path')?.setAttribute('d', icons[action])
    }
    send.setAttribute('aria-label', actionName(action))
    const mod = shortcutLabel('⌘Enter').replace('Enter', '')
    send.title = primary !== alternate
      ? t('composer.sendAltTitle', { primary: actionName(primary), alternate: actionName(alternate), mod })
      : t('composer.sendTitle', { primary: actionName(primary) })
    editor.placeholder = editing ? t('composer.placeholder.editQueued') : active ? (primary === 'steer' ? t('composer.placeholder.steer') : t('composer.placeholder.queue'))
      : running ? t('composer.placeholder.running') : thread?.isDraft ? t('composer.placeholder.draft') : t('composer.placeholder.continue')

    const items = thread?.followUps || []
    const pending = view.pendingFollowUp
    const rendered: (FollowUpItem & { readonly pending?: boolean })[] = pending
      ? [...items, { id: pending.id, text: pending.text, state: 'pending', pending: true }]
      : [...items]
    const key = JSON.stringify([
      currentLocale(),
      thread?.id,
      editing?.id,
      pending?.id,
      pending?.text,
      items.map(item => [item.id, item.state, item.receipt, item.text]),
      ready,
      busy,
      Boolean(draft),
      active,
      thread?.canSteer,
    ])
    if (key === previous) return
    previous = key
    panel.hidden = !rendered.length
    panel.replaceChildren(...rendered.map(item => {
      const row: HTMLDivElement = element('div', '', 'follow-up')
      const displayState = item.receipt ?? item.state
      row.dataset.state = displayState
      const text: HTMLSpanElement = element('span', draftSummary(item.text), 'truncate')
      text.title = text.textContent ?? ''
      if (item.pending) {
        row.dataset.pending = 'true'
        row.setAttribute('aria-busy', 'true')
        row.append(element('small', t('composer.sending')), text)
        return row
      }
      row.append(element('small', item === editing ? t('followUp.editing') : stateLabel(displayState)), text)
      function button(type: 'discard' | 'promote' | 'edit' | 'remove', icon: FollowUpIconName, title: string, disabled = false): void {
        const node: HTMLButtonElement = element('button', '', 'tool-icon')
        node.title = title
        node.setAttribute('aria-label', title)
        node.disabled = disabled || !ready || busy
        const sourceSvg = send.querySelector('svg')
        if (sourceSvg) {
          const svg = sourceSvg.cloneNode(true) as SVGElement
          svg.querySelector('path')?.setAttribute('d', icons[icon])
          node.append(svg)
        }
        node.onclick = () => workspace.action('manageFollowUp', { id: item.id, action: type })
        row.append(node)
      }
      if (item === editing) {
        button('discard', 'remove', t('followUp.cancelEdit'))
        return row
      }
      if (active && item.state === 'queued' && thread?.canSteer !== false && !requiresNewTurn(item.text)) {
        button('promote', 'steer', t('followUp.promote'))
      }
      if (item.state !== 'steering') {
        if (!editing) {
          const queued = item.state === 'queued'
          button('edit', 'edit', queued ? t('followUp.editQueued') : draft ? t('followUp.clearDraftFirst') : t('followUp.restoreToInput'), !queued && Boolean(draft))
        }
        button('remove', 'remove', t('followUp.remove'))
      }
      return row
    }))
  }

  function setModifier(next: boolean): void {
    if (modifier === next) return
    modifier = next
    if (workspace.view().running) refresh(workspace.view())
  }

  window.addEventListener('keyup', event => setModifier(event.metaKey))
  window.addEventListener('blur', () => setModifier(false))
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || composing() || event.keyCode === 229 || document.querySelector('dialog:modal')) return
    setModifier(event.metaKey)
    const target = event.target as HTMLElement | null
    const inEditor = target === editor || target?.id === 'citedDraft'
    const edit = event.altKey && event.key === 'ArrowUp' && inEditor && selection().end === 0
    if (event.key === 'Escape' && inEditor && workspace.view().editing) {
      event.preventDefault()
      workspace.action('manageFollowUp', { id: workspace.view().editing!.id, action: 'discard' })
      return
    }
    const promote = event.key === 'Enter' && ((event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey &&
      (inEditor || !target?.closest?.('input,textarea,select,[contenteditable]'))) ||
      (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey))
    if (!edit && !promote) return
    const view = workspace.view()
    const queued = view.thread?.followUps?.filter(item => item.state === 'queued') || []
    const item = edit ? queued.at(-1) : queued[0]
    if (!item || (edit && view.editing) || item === view.editing || (promote && (view.thread?.canSteer === false || requiresNewTurn(item.text)))) return
    event.preventDefault()
    if (!event.repeat) workspace.action('manageFollowUp', { id: item.id, action: edit ? 'edit' : 'promote' })
  })
  return { render, submit }
}
