import { decodeDraft, encodeDraft } from '../../work/algorithms/composer.ts'
import type {
  DraftCitationEntry,
  DraftFile,
  DraftIssueReference,
  ReplyReference,
} from '../../work/composer-types.ts'
import { supportsTextOnly } from '../../work/algorithms/follow-up.ts'
import { parseSpellCommand } from '../../work/algorithms/spells.ts'
import { apiId } from '../../providers/algorithms/catalog.ts'
import { currentLocale, t } from '../i18n.ts'
import type {
  AssistantCitation,
  AssistantMessage,
  CitationAnchor,
  RevealReference,
  TimelineMessage,
} from './timeline-types.ts'
import { responseReference, responseLabel, moveCitations, replaceDraftText } from './algorithms/response.ts'
import { createDictation } from './dictation.ts'
import type { DictationPort, DictationWorkspace } from './dictation.ts'
import { attachmentStrip, createIntake } from './composer-files.ts'
import type { AttachmentsPort } from './composer-files.ts'
import { createComposerMenu, isSpellDraft, isSpellText } from './composer-menu.ts'
import type { MenuIssue, SuggestPort } from './composer-menu.ts'
import { issueReference } from './composer-issue.ts'
import type { IssueReferenceWorkspace } from './composer-issue.ts'
import { citationEditor } from './citation-editor.ts'

declare const __WORK_COMPOSER__: {
  readonly maxFiles: number
  readonly spells?: {
    readonly maxFocusChars?: number
  }
}

interface ComposerWindow {
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly workAttachments?: AttachmentsPort & SuggestPort
      readonly workDictation?: DictationPort
    }
  }
  readonly devicePixelRatio?: number
}

export interface ComposerViewState {
  readonly project?: { readonly id?: string; readonly path?: string; readonly scratch?: boolean; readonly unavailable?: boolean } | null
  readonly thread?: {
    readonly id: string
    readonly provider?: string
    readonly projectId?: string
    readonly worktreePath?: string
    readonly worktreeUnavailable?: boolean
    readonly worktreeCleaned?: boolean
    readonly approvals?: readonly unknown[]
    readonly messages: readonly TimelineMessage[]
  } | null
  readonly editing?: { readonly id?: string } | null
  readonly ready: boolean
  readonly busy: boolean
  readonly sending: boolean
  readonly running: boolean
  readonly disconnected: boolean
  readonly draft: string
  readonly editorDraft?: string
  readonly drafts: readonly unknown[]
  readonly state: {
    readonly issues?: readonly MenuIssue[]
    readonly spells?: readonly { readonly cmd?: unknown; readonly hint?: unknown }[]
    readonly textGeneration?: { readonly cleanup?: boolean }
  }
}

export interface ComposerWorkspace extends DictationWorkspace, IssueReferenceWorkspace {
  view(): ComposerViewState
  editDraft(draft: string): void
}

export interface ComposerOptions {
  readonly refresh: () => void
  readonly fit: () => void
  readonly submit: (alternate?: boolean) => void
  readonly newSession: (projectId: string | undefined) => void
  readonly reveal: (reference: RevealReference) => void
  readonly openSpell?: (appendix: string) => unknown
}

export interface ComposerController {
  render(view: ComposerViewState): void
  submit(alternate?: boolean): void
  focus(cursor?: number): void
  selection(): { readonly start: number; readonly end: number }
  readonly invalid: boolean
  cite(citation: AssistantCitation, anchor: CitationAnchor): boolean
  reply(message: AssistantMessage, root: HTMLElement | null): void
  text(draft: string): string
  input(event: Event): void
}

const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const EMPTY_FILES: DraftFile[] = []
const composerWindow = (): ComposerWindow => window

function errorMessage(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return undefined
}

function errorField(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'error' in value && typeof value.error === 'string') {
    return value.error
  }
  return undefined
}

function isFailedResult(value: unknown): boolean {
  return value === false || (value !== null && typeof value === 'object' && 'ok' in value && value.ok === false)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && typeof value === 'object' && 'then' in value && typeof value.then === 'function'
}

export function createComposer(
  workspace: ComposerWorkspace,
  { refresh, fit, submit: sendDraft, newSession, reveal, openSpell }: ComposerOptions,
): ComposerController {
  const editor = get<HTMLTextAreaElement>('draft')
  const strip = get<HTMLElement>('attachedFiles')
  const send = get<HTMLButtonElement>('send')
  const pick = get<HTMLButtonElement>('attach')
  const button = get<HTMLButtonElement>('dictate')
  const status = get<HTMLElement>('composerNotice')
  const { workAttachments: attachments, workDictation: voice } = composerWindow().webkit?.messageHandlers || {}
  const limit = editor.maxLength
  const banner = get<HTMLElement>('replyBanner')
  let ownerInit = false
  let ownerProject: string | undefined
  let ownerThread: string | undefined
  let ownerEditing: string | undefined
  let files: DraftFile[] = EMPTY_FILES
  let replyTo: ReplyReference | undefined
  let citations: DraftCitationEntry[] | undefined
  let issue: DraftIssueReference | undefined
  let key = ''
  let textOnly = false
  let incompatible = false
  let speechNotice = false

  function notice(text: string, error = false): void {
    speechNotice = false
    status.hidden = !text
    status.classList.toggle('problem', error)
    status.textContent = text
  }

  function change(
    text: string,
    next: DraftFile[],
    reply: ReplyReference | null | undefined = replyTo,
    refs: readonly DraftCitationEntry[] | undefined = citations,
    ref: DraftIssueReference | null | undefined = issue,
  ): boolean {
    const draft = encodeDraft(text, next, reply, refs, ref)
    if (draft.length > limit) {
      // The open comment editor owns its validation message, including dismissal.
      if (get<HTMLElement>('citationComment').hidden) notice(t('composer.draftTooLong'), true)
      return false
    }
    if (editor.value !== text) {
      const cursor = editor.selectionStart
      editor.value = text
      if (!editor.classList.contains('citation-backing')) editor.setSelectionRange(cursor, cursor)
      fit()
    }
    workspace.editDraft(draft)
    return true
  }

  function setReply(ref: ReplyReference | null): void {
    const view = workspace.view()
    if (!view.ready || view.sending || (view.thread?.approvals?.length && ref)) {
      notice(t('composer.replyBlocked'), true)
      return
    }
    notice('')
    if (change(editor.value, files, ref)) rich.focus()
  }

  get<HTMLButtonElement>('cancelReply').onclick = () => setReply(null)
  get<HTMLButtonElement>('replySource').onclick = () => { if (replyTo) reveal(replyTo) }

  function citeIssue(item: MenuIssue, start: number, end: number): void {
    const current = workspace.view().state.issues?.find(row => row.id === item.id)
    if (!current) return notice(t('composer.issueUnavailable'), true)
    const text = editor.value.slice(0, start) + editor.value.slice(end)
    const refs = moveCitations(citations, start, end, 0)
    if (change(text, files, replyTo, refs, { id: current.id, title: current.title })) rich.focus(start)
  }

  const reference = issueReference(workspace, editor, () => {
    if (change(editor.value, files, replyTo, citations, null)) rich.focus()
  })

  function add(incoming: readonly DraftFile[], start?: number, end?: number): boolean | undefined {
    const merged = new Map<string, DraftFile>(files.map(file => [file.path, file]))
    for (const file of incoming) merged.set(file.path, file)
    if (merged.size > __WORK_COMPOSER__.maxFiles) {
      notice(t('composer.maxFiles', { max: __WORK_COMPOSER__.maxFiles }), true)
      return undefined
    }
    const replacement = start == null ? '' : (incoming[0]?.mention ?? '') + ' '
    const rangeStart = start ?? 0
    const rangeEnd = end ?? rangeStart
    const text = start == null ? editor.value : editor.value.slice(0, rangeStart) + replacement + editor.value.slice(rangeEnd)
    const refs = start == null ? citations : moveCitations(citations, rangeStart, rangeEnd, replacement.length)
    if (!change(text, [...merged.values()], replyTo, refs)) return undefined
    rich.focus(start == null ? undefined : rangeStart + replacement.length)
    return true
  }

  function remove(file: DraftFile): void {
    notice('')
    // Keep longer mentions and unrelated text (e.g. an email) untouched.
    let refs = citations
    let removed = 0
    const text = file.mention ? editor.value.replaceAll(file.mention, (match, index: number, source: string) => {
      if ((index && !/\s/.test(source[index - 1] ?? '')) || /[\p{L}\p{N}._/-]/u.test(source[index + match.length] || '')) return match
      refs = moveCitations(refs, index - removed, index - removed + match.length, 0)
      removed += match.length
      return ''
    }) : editor.value
    change(text, files.filter(item => item.path !== file.path), replyTo, refs)
    rich.focus()
  }

  const draftEditor = () => rich
  const intake = createIntake(attachments, { box: get<HTMLElement>('draftBox'), pick, refresh, add, notice, current: () => files, draftEditor })
  const speech = createDictation(voice, {
    editor, button, refresh, submit, workspace, draftEditor, fit,
    notice(text, error) {
      notice(text, error)
      speechNotice = Boolean(text)
    },
  })
  const menu = createComposerMenu({ editor, menu: get<HTMLElement>('composerMenu'), attachments, voice, workspace, add, citeIssue, notice, newSession, draftEditor })
  const rich = citationEditor(editor, {
    update({ text, citations: nextCitations }) {
      notice('')
      return change(text, files.filter(file => !file.mention || text.includes(file.mention)), replyTo, nextCitations)
    },
    submit,
    reveal,
    menu,
    speech,
    fit,
    refresh,
  })

  function blocked(): boolean {
    return Boolean(incompatible || rich.invalid || intake.busy || reference.blocked || (files.length > 0 && !attachments))
  }

  // Button, Enter, comment shortcuts and completed dictation all use this gate.
  function submit(alternate?: boolean): void {
    if (rich.invalid || intake.busy) return
    const current = workspace.view()
    const rawDraft = current.editorDraft ?? current.draft ?? ''
    if (!current.editing && isSpellDraft(rawDraft)) {
      if (speech.phase) { speech.stop?.(true, alternate); return }
      if (!rich.flush()) return
      const latest = workspace.view()
      const latestDraft = latest.editorDraft ?? latest.draft ?? ''
      if (!latest.editing && isSpellDraft(latestDraft)) {
        if (!latest.ready || latest.busy) return
        const decoded = decodeDraft(latestDraft)
        const spell = parseSpellCommand(decoded.text)
        if (spell?.cmd === 'spell') {
          menu.close()
          if (decoded.files.length || decoded.replyTo || decoded.citations?.length || decoded.issue || decoded.invalidIssue) {
            notice(t('spellbook.inline.withExtras'), true)
            return
          }
          const maxFocus = __WORK_COMPOSER__?.spells?.maxFocusChars
          if (maxFocus && Array.from(spell.appendix).length > maxFocus) {
            notice(t('spellbook.inline.focusMax', { max: maxFocus }), true)
            return
          }
          const failSpell = (msg?: string): void => notice(msg || t('spellbook.inline.unavailable'), true)
          if (typeof openSpell !== 'function') { failSpell(); return }
          const activeThreadId = latest.thread?.id
          const sameDraft = (): boolean => {
            const now = workspace.view()
            return now.thread?.id === activeThreadId && !now.editing && (now.editorDraft ?? now.draft ?? '') === latestDraft
          }
          notice('')
          let result: unknown
          try { result = openSpell(spell.appendix) } catch (error) { failSpell(errorMessage(error)); return }
          if (isFailedResult(result)) { failSpell(errorField(result)); return }
          if (isPromiseLike(result)) {
            result.then(
              value => { if (sameDraft()) { if (isFailedResult(value)) failSpell(errorField(value)); else change('', EMPTY_FILES) } },
              error => { if (sameDraft()) failSpell(errorMessage(error)) },
            )
            return
          }
          if (sameDraft()) change('', EMPTY_FILES)
          return
        }
      }
    }
    if (blocked()) return
    if (speech.phase) { speech.stop?.(true, alternate); return }
    if (!rich.flush()) return
    menu.close()
    if (speechNotice) notice('')
    sendDraft(alternate)
  }

  function render(view: ComposerViewState): void {
    const pid = view.project?.id
    const tid = view.thread?.id
    const eid = view.editing?.id
    const switched = !ownerInit || pid !== ownerProject || tid !== ownerThread || eid !== ownerEditing || view.disconnected
    if (switched) {
      ownerInit = true
      ownerProject = pid
      ownerThread = tid
      ownerEditing = eid
      menu.close()
      intake.reset?.()
      notice('')
      if (speech.phase) speech.cancel?.()
    }
    const rawDraft = view.draft
    const decoded = rawDraft.includes('\x1e') ? decodeDraft(rawDraft) : { text: rawDraft, files: EMPTY_FILES }
    const api = apiId(view.thread?.provider)
    if (api !== textOnly) {
      textOnly = api
      menu.close()
      intake.reset?.()
    }
    const unsupported = Boolean(api && !supportsTextOnly(decoded))
    if (incompatible && !unsupported) notice('')
    incompatible = unsupported
    if (!decoded.files.length && !decoded.replyTo && !decoded.citations && !decoded.issue) {
      if (key !== 'plain') {
        key = 'plain'
        files = EMPTY_FILES
        replyTo = citations = issue = undefined
        editor.maxLength = limit
        banner.hidden = true
        const replySource = get<HTMLElement>('replySource')
        replySource.textContent = ''
        replySource.dataset.linkTooltip = ''
        attachmentStrip(strip, EMPTY_FILES, remove)
      }
    } else {
      const fingerprint = JSON.stringify([currentLocale(), decoded.files, decoded.replyTo, decoded.citations, decoded.issue])
      if (key !== fingerprint) {
        key = fingerprint
        files = decoded.files
        replyTo = decoded.replyTo
        citations = decoded.citations
        issue = decoded.issue
        editor.maxLength = limit - encodeDraft('', files, replyTo, citations, issue).length
        banner.hidden = !replyTo
        const strong = banner.querySelector('strong')
        if (strong) {
          strong.textContent = replyTo?.agents.length
            ? t('composer.replyingToAgents', { agents: replyTo.agents.join(t('composer.listSeparator')) })
            : t('composer.replyingTo')
        }
        const replySource = get<HTMLElement>('replySource')
        replySource.textContent = replyTo ? responseLabel(replyTo) : ''
        replySource.dataset.linkTooltip = replyTo?.text || ''
        attachmentStrip(strip, files, remove)
      }
    }
    reference.render(decoded, view, switched)
    rich.sync(decoded, switched)
    if (!api && (attachments || view.state.issues) && !view.editing && !view.running) {
      editor.placeholder = t('composer.placeholder.rich', {
        issues: view.state.issues ? t('composer.placeholder.issuesHint') : '',
        attachments: attachments ? t('composer.placeholder.attachmentsHint') : '',
      })
    }
    const unavailable = !view.thread || !view.ready || view.sending || Boolean(intake.busy)
    pick.disabled = Boolean(api || unavailable || speech.phase)
    button.disabled = Boolean(unavailable || (speech.phase && speech.phase !== 'recording'))
    if (incompatible) notice(t('models.incompatibleDraft'), true)
    else if (files.length && !attachments) notice(t('composer.attachmentsDisabled'), true)
    const isSpell = !view.editing && isSpellText(decoded.text)
    if (isSpell ? (rich.invalid || Boolean(intake.busy)) : blocked()) send.disabled = true
    else if (speech.phase === 'recording') {
      send.hidden = false
      send.disabled = view.busy
      send.title = t('composer.dictateSend')
    } else if (speech.phase) send.disabled = true
  }

  return {
    render,
    submit,
    focus: rich.focus,
    selection: rich.selection,
    get invalid() { return rich.invalid },
    cite(citation, anchor) {
      const { thread, ready, sending } = workspace.view()
      if (!thread || !ready || sending || thread.approvals?.length || speech.phase || intake.busy ||
          !thread.messages.some(row => row.id === citation.messageId && row.role === 'assistant')) {
        notice(t('composer.citeBlocked'), true)
        return false
      }
      return rich.insert({ ...citation, threadId: thread.id }, anchor)
    },
    reply(message, root) {
      const thread = workspace.view().thread
      if (root && thread?.messages.some(item => item.id === message.id)) {
        setReply(responseReference(root, message, thread.messages))
      }
    },
    text: draft => {
      const text = decodeDraft(draft).text
      return speech.displayText?.(text) ?? text
    },
    input(event) {
      if (!speech.phase && !intake.busy) notice('')
      const text = editor.value.replaceAll('\x1e', '')
      const refs = citations && replaceDraftText(decodeDraft(workspace.view().draft), text)
      change(text, files.filter(file => !file.mention || text.includes(file.mention)), replyTo, refs)
      if (!('isComposing' in event) || !event.isComposing) menu.update()
    },
  }
}
