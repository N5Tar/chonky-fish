import { decodeDraft, encodeDraft } from '../../work/algorithms/composer.js'
import { supportsTextOnly } from '../../work/algorithms/follow-up.js'
import { parseSpellCommand } from '../../work/algorithms/spells.js'
import { apiId } from '../../providers/algorithms/catalog.js'
import { currentLocale, t } from '../i18n.js'
import { responseReference, responseLabel, moveCitations, replaceDraftText } from './algorithms/response.js'
import { createDictation } from './dictation.js'
import { attachmentStrip, createIntake } from './composer-files.js'
import { createComposerMenu, isSpellDraft, isSpellText } from './composer-menu.js'
import { issueReference } from './composer-issue.js'
import { citationEditor } from './citation-editor.js'

const get = id => document.getElementById(id)
const EMPTY_FILES = []

export function createComposer(workspace, { refresh, fit, submit: sendDraft, newSession, reveal, openSpell }) {
  const editor = get('draft'), strip = get('attachedFiles'), send = get('send')
  const pick = get('attach'), button = get('dictate'), status = get('composerNotice')
  const { workAttachments: attachments, workDictation: voice } = window.webkit?.messageHandlers || {}
  const limit = editor.maxLength
  const banner = get('replyBanner')
  let ownerInit = false, ownerProject, ownerThread, ownerEditing
  let files = EMPTY_FILES, replyTo, citations, issue, key = ''
  let textOnly = false, incompatible = false
  function notice(text, error = false) {
    status.hidden = !text
    status.classList.toggle('problem', error)
    status.textContent = text
  }
  function change(text, next, reply = replyTo, refs = citations, reference = issue) {
    const draft = encodeDraft(text, next, reply, refs, reference)
    if (draft.length > limit) {
      // The open comment editor owns its validation message, including dismissal.
      if (get('citationComment').hidden) notice(t('composer.draftTooLong'), true)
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
  function setReply(reference) {
    const view = workspace.view()
    if (!view.ready || view.sending || view.thread?.approvals?.length && reference) {
      return notice(t('composer.replyBlocked'), true)
    }
    notice('')
    if (change(editor.value, files, reference)) rich.focus()
  }
  get('cancelReply').onclick = () => setReply(null)
  get('replySource').onclick = () => replyTo && reveal(replyTo)
  function citeIssue(item, start, end) {
    const current = workspace.view().state.issues?.find(row => row.id === item.id)
    if (!current) return notice(t('composer.issueUnavailable'), true)
    const text = editor.value.slice(0, start) + editor.value.slice(end)
    const refs = moveCitations(citations, start, end, 0)
    if (change(text, files, replyTo, refs, { id: current.id, title: current.title })) rich.focus(start)
  }
  const reference = issueReference(workspace, editor, () => {
    if (change(editor.value, files, replyTo, citations, null)) rich.focus()
  })
  function add(incoming, start, end) {
    const merged = new Map(files.map(file => [file.path, file]))
    for (const file of incoming) merged.set(file.path, file)
    if (merged.size > __WORK_COMPOSER__.maxFiles) return notice(t('composer.maxFiles', { max: __WORK_COMPOSER__.maxFiles }), true)
    const replacement = start == null ? '' : incoming[0].mention + ' '
    const text = start == null ? editor.value : editor.value.slice(0, start) + replacement + editor.value.slice(end)
    const refs = start == null ? citations : moveCitations(citations, start, end, replacement.length)
    if (!change(text, [...merged.values()], replyTo, refs)) return
    rich.focus(start == null ? undefined : start + replacement.length)
    return true
  }
  function remove(file) {
    notice('')
    // Keep longer mentions and unrelated text (e.g. an email) untouched.
    let refs = citations, removed = 0
    const text = file.mention ? editor.value.replaceAll(file.mention, (match, index, source) => {
      if ((index && !/\s/.test(source[index - 1])) || /[\p{L}\p{N}._/-]/u.test(source[index + match.length] || '')) return match
      refs = moveCitations(refs, index - removed, index - removed + match.length, 0)
      removed += match.length
      return ''
    }) : editor.value
    change(text, files.filter(item => item.path !== file.path), replyTo, refs)
    rich.focus()
  }
  const draftEditor = () => rich
  const intake = createIntake(attachments, { box: get('draftBox'), pick, refresh, add, notice, current: () => files, draftEditor })
  const speech = createDictation(voice, { editor, button, refresh, notice, submit, workspace, draftEditor })
  const menu = createComposerMenu({ editor, menu: get('composerMenu'), attachments, voice, workspace, add, citeIssue, notice, newSession, draftEditor })
  const rich = citationEditor(editor, {
    update({ text, citations }) {
      notice('')
      return change(text, files.filter(file => !file.mention || text.includes(file.mention)), replyTo, citations)
    },
    submit, reveal, menu, speech, fit, refresh,
  })

  function blocked() {
    return incompatible || rich.invalid || intake.busy || reference.blocked || (files.length > 0 && !attachments)
  }
  // Button, Enter, comment shortcuts and completed dictation all use this gate.
  function submit(alternate) {
    if (rich.invalid || intake.busy) return
    const current = workspace.view()
    const rawDraft = current.editorDraft ?? current.draft ?? ''
    if (!current.editing && isSpellDraft(rawDraft)) {
      if (speech.phase) return speech.stop(true, alternate)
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
            return notice(t('spellbook.inline.withExtras'), true)
          }
          const maxFocus = __WORK_COMPOSER__?.spells?.maxFocusChars
          if (maxFocus && Array.from(spell.appendix).length > maxFocus) {
            return notice(t('spellbook.inline.focusMax', { max: maxFocus }), true)
          }
          const failSpell = msg => notice(msg || t('spellbook.inline.unavailable'), true)
          const failedResult = value => value === false || (value && typeof value === 'object' && value.ok === false)
          if (typeof openSpell !== 'function') return failSpell()
          const activeThreadId = latest.thread?.id
          const sameDraft = () => {
            const now = workspace.view()
            return now.thread?.id === activeThreadId && !now.editing && (now.editorDraft ?? now.draft ?? '') === latestDraft
          }
          notice('')
          let result
          try { result = openSpell(spell.appendix) } catch (error) { return failSpell(error?.message) }
          if (failedResult(result)) return failSpell(result?.error)
          if (result && typeof result.then === 'function') {
            result.then(
              value => { if (sameDraft()) failedResult(value) ? failSpell(value?.error) : change('', EMPTY_FILES) },
              error => { if (sameDraft()) failSpell(error?.message) },
            )
            return
          }
          if (sameDraft()) change('', EMPTY_FILES)
          return
        }
      }
    }
    if (blocked()) return
    if (speech.phase) return speech.stop(true, alternate)
    if (!rich.flush()) return
    menu.close()
    sendDraft(alternate)
  }
  function render(view) {
    const pid = view.project?.id, tid = view.thread?.id, eid = view.editing?.id
    const switched = !ownerInit || pid !== ownerProject || tid !== ownerThread || eid !== ownerEditing || view.disconnected
    if (switched) {
      ownerInit = true
      ownerProject = pid
      ownerThread = tid
      ownerEditing = eid
      menu.close()
      intake.reset?.()
      notice('')
      if (speech.phase) speech.cancel()
    }
    const rawDraft = view.draft
    const decoded = rawDraft.includes('\x1e') ? decodeDraft(rawDraft) : { text: rawDraft, files: EMPTY_FILES }
    const api = apiId(view.thread?.provider)
    if (api !== textOnly) {
      textOnly = api
      menu.close()
      intake.reset?.()
    }
    const unsupported = api && !supportsTextOnly(decoded)
    if (incompatible && !unsupported) notice('')
    incompatible = unsupported
    if (!decoded.files.length && !decoded.replyTo && !decoded.citations && !decoded.issue) {
      if (key !== 'plain') {
        key = 'plain'
        files = EMPTY_FILES
        replyTo = citations = issue = undefined
        editor.maxLength = limit
        banner.hidden = true
        get('replySource').textContent = ''
        get('replySource').dataset.linkTooltip = ''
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
        banner.querySelector('strong').textContent = replyTo?.agents.length
          ? t('composer.replyingToAgents', { agents: replyTo.agents.join(t('composer.listSeparator')) })
          : t('composer.replyingTo')
        get('replySource').textContent = replyTo ? responseLabel(replyTo) : ''
        get('replySource').dataset.linkTooltip = replyTo?.text || ''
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
    const unavailable = !view.thread || !view.ready || view.sending || intake.busy
    pick.disabled = Boolean(api || unavailable || speech.phase)
    button.disabled = Boolean(unavailable || (speech.phase && speech.phase !== 'recording'))
    if (incompatible) notice(t('models.incompatibleDraft'), true)
    else if (files.length && !attachments) notice(t('composer.attachmentsDisabled'), true)
    const isSpell = !view.editing && isSpellText(decoded.text)
    if (isSpell ? (rich.invalid || intake.busy) : blocked()) send.disabled = true
    else if (speech.phase === 'recording') {
      send.hidden = false
      send.disabled = view.busy
      send.title = t('composer.dictateSend')
    } else if (speech.phase) send.disabled = true
  }
  return {
    render, submit, focus: rich.focus, selection: rich.selection,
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
      if (thread?.messages.some(item => item.id === message.id)) setReply(responseReference(root, message, thread.messages))
    },
    text: draft => decodeDraft(draft).text,
    input(event) {
      if (!speech.phase && !intake.busy) notice('')
      const text = editor.value.replaceAll('\x1e', '')
      const refs = citations && replaceDraftText(decodeDraft(workspace.view().draft), text)
      change(text, files.filter(file => !file.mention || text.includes(file.mention)), replyTo, refs)
      if (!event.isComposing) menu.update()
    },
  }
}
