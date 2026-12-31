import { onLocaleChange, t } from '../i18n.ts'
import { element } from './elements.ts'
import {
  issueSources,
  mountIssueReference,
  type IssueContentNote,
  type IssueSourceDraft,
  type IssueSourceProject,
  type IssueSourceThread,
} from './issue-content.tsx'
import type { DraftIssueReference } from '../../work/composer-types.ts'

export interface IssueSummaryItem {
  readonly id: number
  readonly title: string
  readonly count: number
}

export interface IssueReferenceView {
  readonly ready: boolean
  readonly sending: boolean
  readonly drafts: readonly unknown[]
  readonly state: {
    readonly issues?: readonly IssueSummaryItem[]
    readonly projects?: readonly IssueSourceProject[]
    readonly threads?: readonly IssueSourceThread[]
  }
}

export interface IssueReferenceWorkspace {
  view(): IssueReferenceView
  issues(input: Record<string, unknown>, sourceId?: string): Promise<unknown>
}

export interface IssueReferenceController {
  render(
    draft: { readonly issue?: DraftIssueReference; readonly invalidIssue?: true },
    view: IssueReferenceView,
    switched: boolean,
  ): void
  readonly blocked: boolean
}

const label = (issue: Pick<DraftIssueReference, 'id' | 'title'>): string => '#' + issue.id + ' ' + issue.title

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isIssueSourceDraft(item: unknown): item is IssueSourceDraft {
  return isRecord(item) && typeof item.id === 'string'
}

function isIssueContentNote(item: unknown): item is IssueContentNote {
  return isRecord(item) && typeof item.text === 'string'
}

type ParsedIssueRead =
  | { readonly status: 'ok'; readonly id: number; readonly notes: readonly IssueContentNote[] }
  | { readonly status: 'mismatch' }
  | { readonly status: 'invalid' }

function parseIssueRead(raw: unknown, expectedId: number): ParsedIssueRead {
  if (!isRecord(raw) || typeof raw.id !== 'number' || !Array.isArray(raw.notes)) return { status: 'invalid' }
  if (raw.id !== expectedId) return { status: 'mismatch' }
  if (!raw.notes.every(isIssueContentNote)) return { status: 'invalid' }
  return { status: 'ok', id: raw.id, notes: raw.notes }
}

function errorMessage(error: unknown, fallback: string): string {
  if (isRecord(error) && typeof error.message === 'string' && error.message) return error.message
  return fallback
}

// A reference stays removable when the plugin is off. Load the shared text
// only on demand and never copy the preview back into the saved draft.
export function issueReference(
  workspace: IssueReferenceWorkspace,
  editor: HTMLElement,
  remove: () => void,
): IssueReferenceController {
  const chip: HTMLDivElement = element('div', '', 'issue-reference')
  const show: HTMLButtonElement = element('button', '', 'truncate')
  const cancel: HTMLButtonElement = element('button', '×', 'tool-icon')
  const reason: HTMLElement = element('small')
  show.type = cancel.type = 'button'
  cancel.setAttribute('aria-label', t('issues.ref.removeAria'))
  cancel.onclick = remove
  chip.append(show, cancel, reason)
  chip.hidden = true
  editor.before(chip)

  let dialog: HTMLDialogElement | null = null
  let current: IssueSummaryItem | undefined
  let lastDraft: { readonly issue?: DraftIssueReference; readonly invalidIssue?: true } = {}
  let lastView: IssueReferenceView | null = null

  function syncText() {
    cancel.setAttribute('aria-label', t('issues.ref.removeAria'))
    if (chip.hidden || !lastView) return
    const { issue, invalidIssue } = lastDraft
    const issues = lastView.state.issues
    const target = current || issue
    show.textContent = invalidIssue ? t('issues.ref.invalid') : (target ? label(target) : '')
    show.title = t('issues.ref.previewTitle', { label: show.textContent })
    reason.textContent = invalidIssue ? t('issues.ref.reselect') :
      !issues ? t('issues.ref.pluginDisabled') : !current ? t('issues.ref.deleted') : !current.count ? t('issues.emptyTitle') : ''
    reason.hidden = !reason.textContent
  }

  onLocaleChange(syncText)

  show.onclick = async () => {
    if (!current || dialog?.open) return
    const issueId = current.id
    const preview: HTMLDialogElement = element('dialog', '', 'issue-dialog issue-reference-preview')
    dialog = preview
    const heading: HTMLHeadingElement = element('h3', label(current), 'cf-dialog-title')
    const close: HTMLButtonElement = element('button', t('issues.ref.close'), 'cf-btn is-ghost is-sm')
    const content: HTMLDivElement = element('div', t('issues.loading'), 'issue-reference-content')
    const bar: HTMLElement = element('header')
    bar.append(heading, close)
    preview.setAttribute('aria-label', t('issues.ref.previewAria'))
    preview.append(bar, element('small', t('issues.ref.previewHint')), content)
    let dispose: (() => void) | undefined
    preview.onclose = () => {
      dispose?.()
      preview.remove()
      if (dialog === preview) dialog = null
    }
    close.onclick = () => preview.close()
    document.body.append(preview)
    preview.showModal()
    try {
      const raw = await workspace.issues({ action: 'read', issueId })
      if (!preview.open) return
      const parsed = parseIssueRead(raw, issueId)
      if (parsed.status === 'mismatch') return
      if (parsed.status === 'invalid') {
        content.textContent = t('issues.ref.readFailed')
        return
      }
      if (parsed.notes.length) {
        const view = workspace.view()
        const drafts = view.drafts.filter(isIssueSourceDraft)
        const sources = issueSources({ state: view.state, drafts })
        dispose = mountIssueReference(content, { id: parsed.id, notes: parsed.notes }, sources, input => workspace.issues({ ...input }))
      } else content.textContent = t('issues.ref.empty')
    } catch (error) {
      content.textContent = errorMessage(error, t('issues.ref.readFailed'))
    }
  }

  return {
    render(draft, view, switched) {
      lastDraft = draft
      lastView = view
      const { issue, invalidIssue } = draft
      const issues = view.state.issues
      const next = issue && issues?.find(row => row.id === issue.id)
      if (switched || next?.id !== current?.id || next?.count !== current?.count) dialog?.close()
      current = next
      chip.hidden = !issue && !invalidIssue
      if (chip.hidden) { cancel.setAttribute('aria-label', t('issues.ref.removeAria')); return }
      show.disabled = !current || !view.ready
      cancel.disabled = view.sending
      syncText()
    },
    get blocked() { return !chip.hidden && !current?.count },
  }
}
