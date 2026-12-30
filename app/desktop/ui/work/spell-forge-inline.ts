import { onLocaleChange, t } from '../i18n.js'
import { createOwnerAvatarIcon } from '../conversation/row.js'
import { resolveThreadAvatar } from './algorithms/agent-persona.js'
import { element } from './elements.js'
import {
  SPELL_CATEGORIES,
  countSpellChars,
  getSpellLimits,
  makeIcon,
  makeSigil,
  normalizeCategory,
  normalizeCmdInput,
  validateSpellDraft,
} from './spellbook-rules.js'
import {
  applyCancel,
  applyForgeError,
  applyForgeSuccess,
  applySaveError,
  applySaveSuccess,
  beginInlineSave,
  beginReforge,
  buildInitialForgeRequest,
  canStartInlineSpell,
  checkStartConflict,
  createInlineSpellEntry,
  pruneRemovedThreads,
  shouldIgnoreListResult,
  toExistingSpellRecords,
  updateInlineDraft,
  updateInlineFocus,
} from './algorithms/spell-forge-inline.ts'
import type {
  DraftValidationResult,
  ForgeCandidateInput,
  InlineSpellEntry,
  SpellCategory,
  SpellDraft,
  SpellLimits,
  SpellRecord,
  WorkViewLike,
} from './algorithms/spell-forge-inline.ts'

export type InlineSpellStartResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

export interface InlineSpellWorkspace {
  view(): WorkViewLike
  spells?(input: Record<string, unknown>): Promise<{ spells?: unknown; candidate?: ForgeCandidateInput } | undefined>
}

export interface InlineSpellForgeOptions {
  readonly focusComposer?: () => void
  readonly container?: HTMLElement | null
  readonly feed?: HTMLElement | null
  readonly messages?: HTMLElement | null
}

export interface InlineSpellForge {
  start(focus?: string): InlineSpellStartResult
  sync(view?: WorkViewLike): void
  dispose(): void
}

const catText = (cat: SpellCategory): string => t('spellbook.cat.' + cat)
const spellHelpers = {
  countChars: (value: string): number => countSpellChars(value),
  normalizeCmd: (value: unknown): string => normalizeCmdInput(value),
  normalizeCategory: (value: unknown): SpellCategory => normalizeCategory(value) as SpellCategory,
  validateDraft: (
    draft: SpellDraft,
    limits: SpellLimits,
    existing: readonly SpellRecord[],
  ): DraftValidationResult => validateSpellDraft(draft, limits, [...existing]) as DraftValidationResult,
}

function errorMessage(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message) return message
  }
  return fallback
}

function ownerAvatarSrc(): string {
  return document.getElementById('companion')?.querySelector('img')?.getAttribute('src') || ''
}

function createNode<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = element(tag, text, className) as HTMLElementTagNameMap[K]
  return node
}

function setButtonLabel(button: HTMLButtonElement, labelNode: HTMLSpanElement, text: string): void {
  if (labelNode.textContent !== text) labelNode.textContent = text
  button.dataset.label = text
}

function isSpellRecordArray(value: unknown): value is SpellRecord[] {
  return Array.isArray(value) && value.every(
    item => item !== null && typeof item === 'object' && typeof (item as { cmd?: unknown }).cmd === 'string',
  )
}

interface CardDom {
  userRow: HTMLElement
  userFocus: HTMLSpanElement
  assistantRow: HTMLElement
  assistantAvatar: HTMLSpanElement
  card: HTMLElement
  sigil: HTMLSpanElement
  statusTitle: HTMLElement
  badge: HTMLSpanElement
  dismissBtn: HTMLButtonElement
  forgingBlock: HTMLElement
  forgingHint: HTMLParagraphElement
  savedBlock: HTMLElement
  savedText: HTMLParagraphElement
  savedHint: HTMLParagraphElement
  focusWrap: HTMLElement
  focusLabel: HTMLLabelElement
  focusInput: HTMLTextAreaElement
  focusMeta: HTMLSpanElement
  fieldsWrap: HTMLElement
  cmdLabel: HTMLLabelElement
  cmdInput: HTMLInputElement
  hintLabel: HTMLLabelElement
  hintInput: HTMLInputElement
  bodyLabel: HTMLLabelElement
  meterBar: HTMLProgressElement
  meterText: HTMLSpanElement
  bodyInput: HTMLTextAreaElement
  catLabel: HTMLSpanElement
  catGroup: HTMLElement
  catButtons: Record<SpellCategory, { btn: HTMLButtonElement; label: HTMLSpanElement }>
  noticeBox: HTMLDivElement
  errorBox: HTMLDivElement
  actionsRow: HTMLElement
  saveBtn: HTMLButtonElement
  saveLabel: HTMLSpanElement
  reforgeBtn: HTMLButtonElement
  reforgeLabel: HTMLSpanElement
  cancelBtn: HTMLButtonElement
  cancelLabel: HTMLSpanElement
  renderedEntryId: string
  renderedAvatar: string
  renderedSigil: string
}

export function createInlineSpellForge(
  workspace: InlineSpellWorkspace,
  options: InlineSpellForgeOptions = {},
): InlineSpellForge {
  const limits = getSpellLimits() as SpellLimits
  const entries = new Map<string, InlineSpellEntry>()
  let loadedSpells: SpellRecord[] | null = null
  let listSeq = 0
  let dataVersion = 0
  let globalSeq = 0
  let entryCounter = 0
  let activeThreadId = workspace.view()?.thread?.id || ''
  let disposed = false
  let dom: CardDom | null = null

  let renderedLocale = ''

  const root = (): HTMLElement | null => options.container ?? document.getElementById('spellForgeFeed')
  const feedEl = (): HTMLElement | null => options.feed ?? document.getElementById('feed')
  const messagesEl = (): HTMLElement | null => options.messages ?? document.getElementById('messages')
  const currentEntry = (): InlineSpellEntry | null => (activeThreadId ? entries.get(activeThreadId) ?? null : null)

  function clearInvalid(ui: CardDom): void {
    for (const node of [ui.focusInput, ui.cmdInput, ui.hintInput, ui.bodyInput]) {
      node.removeAttribute('aria-invalid')
    }
  }

  function focusField(ui: CardDom, field: InlineSpellEntry['errorField']): void {
    const target = field === 'focus' ? ui.focusInput
      : field === 'cmd' ? ui.cmdInput
        : field === 'hint' ? ui.hintInput
          : field === 'body' ? ui.bodyInput
            : null
    if (!target) return
    target.setAttribute('aria-invalid', 'true')
    target.focus?.()
  }

  function scrollToInteraction(host: HTMLElement): void {
    const feed = feedEl()
    const scroll = (): void => {
      if (disposed || host.hidden) return
      if (feed && typeof feed.scrollHeight === 'number') {
        feed.scrollTop = feed.scrollHeight
      }
      host.scrollIntoView?.({ block: 'end' })
    }
    scroll()
    if (typeof queueMicrotask === 'function') queueMicrotask(scroll)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(scroll)
    }
  }

  function refreshListInBackground(): void {
    if (typeof workspace.spells !== 'function' || !workspace.view()?.ready) return
    const reqSeq = ++listSeq
    const reqVersion = dataVersion
    void workspace.spells({ action: 'list' }).then(
      data => {
        if (disposed || shouldIgnoreListResult(reqSeq, listSeq, reqVersion, dataVersion)) return
        if (isSpellRecordArray(data?.spells)) loadedSpells = data.spells
      },
      () => {
        // Non-blocking: state.spells remains available as a fallback, and save validates on the backend.
      },
    )
  }

  function syncAvatarLayout(host: HTMLElement): void {
    const messages = messagesEl()
    const layout = messages?.dataset?.avatarLayout
    if (layout) host.dataset.avatarLayout = layout
    else delete host.dataset.avatarLayout
  }

  function syncLabels(ui: CardDom): void {
    const loc = t('spellbook.inline.regionLabel') + '|' + t('spellbook.cat.debug')
    if (renderedLocale === loc) return
    renderedLocale = loc
    const host = root()
    if (host) host.setAttribute('aria-label', t('spellbook.inline.regionLabel'))
    ui.userRow.setAttribute('aria-label', t('spellbook.inline.userLabel'))
    ui.assistantRow.setAttribute('aria-label', t('spellbook.inline.assistantLabel'))
    ui.dismissBtn.setAttribute('aria-label', t('spellbook.inline.dismiss'))
    ui.dismissBtn.title = t('spellbook.inline.dismiss')
    ui.forgingHint.textContent = t('spellbook.inline.forgingHint')
    ui.savedHint.textContent = t('spellbook.inline.savedHint')
    ui.focusLabel.textContent = t('spellbook.inline.focusLabel')
    ui.focusInput.placeholder = t('spellbook.forge.focusPlaceholder')
    ui.cmdLabel.textContent = t('spellbook.field.cmd')
    ui.cmdInput.placeholder = t('spellbook.field.cmdPlaceholder')
    ui.hintLabel.textContent = t('spellbook.field.hintForge')
    ui.hintInput.placeholder = t('spellbook.field.hintPlaceholder')
    ui.bodyLabel.textContent = t('spellbook.field.bodyLimit', { max: limits.maxChars })
    ui.bodyInput.placeholder = t('spellbook.forge.draftPlaceholder')
    ui.catLabel.textContent = t('spellbook.field.category')
    ui.catGroup.setAttribute('aria-label', t('spellbook.field.category'))
    for (const cat of SPELL_CATEGORIES as readonly SpellCategory[]) {
      ui.catButtons[cat].label.textContent = catText(cat)
    }
  }

  function syncEntryControls(ui: CardDom, entry: InlineSpellEntry, view: WorkViewLike): void {
    const online = Boolean(view?.ready) && !view?.disconnected
    const offlineNotice = !online && entry.phase !== 'saved' ? t('spellbook.inline.disconnected') : ''
    const isForging = entry.phase === 'forging'
    const isSaving = entry.saving
    const isReady = entry.phase === 'ready'
    const isError = entry.phase === 'error'
    const isSaved = entry.phase === 'saved'
    const showFields = entry.hasCandidate && !isSaved
    const focusLen = countSpellChars(entry.focus)
    const focusOver = focusLen > limits.maxFocusChars
    const bodyLen = countSpellChars(entry.draft.body)
    const bodyOver = bodyLen > limits.maxChars

    ui.assistantRow.dataset.phase = entry.phase
    ui.card.dataset.phase = entry.phase
    ui.card.setAttribute('aria-busy', String(isForging || isSaving))

    const sigilKey = isSaved ? 'spark' : entry.hasCandidate ? entry.draft.category : 'spark'
    if (ui.renderedSigil !== sigilKey) {
      ui.renderedSigil = sigilKey
      ui.card.dataset.cat = sigilKey
      ui.sigil.replaceChildren(makeSigil(sigilKey))
    }

    if (isForging) {
      ui.statusTitle.textContent = t('spellbook.inline.forgingTitle')
    } else if (isSaved) {
      ui.statusTitle.textContent = t('spellbook.inline.savedBadge')
    } else if (isError) {
      ui.statusTitle.textContent = t('spellbook.inline.errorTitle')
    } else {
      ui.statusTitle.textContent = t('spellbook.inline.readyTitle')
    }

    ui.badge.textContent = isSaved && entry.savedCmd ? '/' + entry.savedCmd : '/spell'
    ui.dismissBtn.hidden = isSaving

    ui.forgingBlock.hidden = !isForging
    ui.savedBlock.hidden = !isSaved
    if (isSaved) {
      ui.savedText.textContent = t('spellbook.forge.savedToast', { cmd: entry.savedCmd })
    }

    ui.focusWrap.hidden = isSaved
    ui.focusInput.disabled = isForging || isSaving
    ui.focusMeta.textContent = t('spellbook.forge.focusCount', { count: focusLen, max: limits.maxFocusChars })
    ui.focusMeta.classList.toggle('is-over', focusOver)
    if (focusOver) ui.focusInput.setAttribute('aria-invalid', 'true')
    else if (entry.errorField !== 'focus') ui.focusInput.removeAttribute('aria-invalid')

    ui.fieldsWrap.hidden = !showFields
    ui.cmdInput.disabled = isForging || isSaving
    ui.hintInput.disabled = isForging || isSaving
    ui.bodyInput.disabled = isForging || isSaving

    const clamped = Math.min(Math.max(0, bodyLen), limits.maxChars)
    ui.meterBar.max = Math.max(1, limits.maxChars)
    ui.meterBar.value = clamped
    ui.meterBar.classList.toggle('is-over', bodyOver)
    ui.meterBar.classList.toggle('is-warn', !bodyOver && bodyLen > Math.floor(limits.maxChars * 0.83))
    ui.meterText.textContent = t('spellbook.meterDetailCustom', { count: bodyLen, max: limits.maxChars })
    ui.meterText.classList.toggle('is-over', bodyOver)

    for (const cat of SPELL_CATEGORIES as readonly SpellCategory[]) {
      const btn = ui.catButtons[cat].btn
      btn.setAttribute('aria-pressed', String(entry.draft.category === cat))
      btn.disabled = isForging || isSaving
    }

    const noteText = offlineNotice || entry.notice
    ui.noticeBox.hidden = !noteText
    ui.noticeBox.textContent = noteText

    ui.errorBox.hidden = !entry.error || isSaved
    ui.errorBox.textContent = entry.error

    ui.actionsRow.hidden = isSaved
    ui.saveBtn.hidden = !isReady && !(isForging && entry.hasCandidate)
    ui.saveBtn.disabled = !online || isForging || isSaving || !isReady
    ui.saveBtn.setAttribute('aria-busy', String(isSaving))
    setButtonLabel(ui.saveBtn, ui.saveLabel, t(isSaving ? 'spellbook.forge.learning' : 'spellbook.forge.learn'))

    ui.reforgeBtn.hidden = isForging
    ui.reforgeBtn.disabled = !online || isSaving || focusOver
    setButtonLabel(
      ui.reforgeBtn,
      ui.reforgeLabel,
      t(entry.hasCandidate ? 'spellbook.forge.reforge' : 'spellbook.inline.retry'),
    )

    ui.cancelBtn.hidden = isSaved
    ui.cancelBtn.disabled = isSaving
    setButtonLabel(ui.cancelBtn, ui.cancelLabel, t('spellbook.insp.cancel'))
  }

  function syncInputValues(ui: CardDom, entry: InlineSpellEntry): void {
    const trimmedEnd = entry.rawFocus.trimEnd()
    const requestText = trimmedEnd.trim()
      ? (trimmedEnd.includes('\n') ? '\n' + trimmedEnd : ' ' + trimmedEnd.trimStart())
      : ''
    ui.userFocus.textContent = requestText
    ui.focusInput.value = entry.focus
    ui.cmdInput.value = entry.draft.cmd
    ui.hintInput.value = entry.draft.hint
    ui.bodyInput.value = entry.draft.body
    clearInvalid(ui)
  }

  function handleCancel(): void {
    const entry = currentEntry()
    if (!entry) return
    if (!applyCancel(entry, ++globalSeq)) return
    entries.delete(entry.threadId)
    render(workspace.view(), false)
    options.focusComposer?.()
  }

  function handleDismiss(): void {
    const entry = currentEntry()
    if (!entry || entry.saving) return
    handleCancel()
  }

  function runForgeRequest(entry: InlineSpellEntry, payload: ReturnType<typeof buildInitialForgeRequest> | { action: 'forge'; threadId: string; focus: string; previous?: string }): void {
    const reqSeq = entry.seq
    const reqThreadId = entry.threadId
    if (typeof workspace.spells !== 'function') {
      applyForgeError(entry, reqSeq, reqThreadId, t('spellbook.inline.unavailable'))
      if (activeThreadId === reqThreadId) render(workspace.view(), false)
      return
    }
    void workspace.spells(payload as unknown as Record<string, unknown>).then(
      data => {
        if (disposed || entries.get(reqThreadId) !== entry) return
        const updated = applyForgeSuccess(
          entry,
          reqSeq,
          reqThreadId,
          data?.candidate,
          spellHelpers,
          t('spellbook.forge.emptyCandidate'),
        )
        if (!updated) return
        if (activeThreadId !== reqThreadId) {
          if (dom && dom.renderedEntryId === entry.id) dom.renderedEntryId = ''
          return
        }
        render(workspace.view(), true)
        if (dom && entry.phase === 'ready') scrollToInteraction(root()!)
      },
      (error: unknown) => {
        if (disposed || entries.get(reqThreadId) !== entry) return
        const message = errorMessage(error, t('spellbook.forge.failed'))
        const updated = applyForgeError(entry, reqSeq, reqThreadId, message)
        if (!updated || activeThreadId !== reqThreadId) return
        render(workspace.view(), false)
      },
    )
  }

  function handleReforge(): void {
    const entry = currentEntry()
    const view = workspace.view()
    if (!entry) return
    if (!view?.ready || view?.disconnected) {
      entry.notice = t('spellbook.inline.disconnected')
      render(view, false)
      return
    }
    const plan = beginReforge(entry, ++globalSeq, limits, spellHelpers.countChars)
    if (!plan.ok) {
      if (entry.phase !== 'forging' && !entry.saving && plan.count > limits.maxFocusChars) {
        entry.error = t('spellbook.forge.focusTooLong', { max: limits.maxFocusChars, count: plan.count })
        entry.errorField = 'focus'
        render(view, false)
        if (dom) focusField(dom, 'focus')
      }
      return
    }
    render(view, false)
    runForgeRequest(entry, plan.payload)
  }

  function handleSave(): void {
    const entry = currentEntry()
    const view = workspace.view()
    if (!entry) return
    if (!view?.ready || view?.disconnected) {
      entry.notice = t('spellbook.inline.disconnected')
      render(view, false)
      return
    }
    const existing = toExistingSpellRecords(loadedSpells, view.state?.spells)
    const plan = beginInlineSave(
      entry,
      limits,
      existing,
      spellHelpers,
      t('spellbook.limitReached', { max: limits.maxEntries }),
    )
    if (!plan.ok) {
      if (plan.reason === 'busy') return
      render(view, false)
      if (dom && plan.field) focusField(dom, plan.field)
      return
    }
    if (typeof workspace.spells !== 'function') {
      applySaveError(entry, entry.seq, entry.threadId, t('spellbook.inline.unavailable'))
      render(view, false)
      return
    }
    const reqSeq = entry.seq
    const reqThreadId = entry.threadId
    render(view, false)
    void workspace.spells(plan.payload as unknown as Record<string, unknown>).then(
      data => {
        if (disposed) return
        listSeq += 1
        dataVersion += 1
        if (isSpellRecordArray(data?.spells)) loadedSpells = data.spells
        if (entries.get(reqThreadId) !== entry) return
        const applied = applySaveSuccess(entry, reqSeq, reqThreadId, plan.payload.spell.cmd)
        if (!applied) return
        if (activeThreadId !== reqThreadId) {
          // Avoid leaving stale success banners in threads the user already navigated away from.
          entries.delete(reqThreadId)
          return
        }
        render(workspace.view(), false)
      },
      (error: unknown) => {
        if (disposed || entries.get(reqThreadId) !== entry) return
        const message = errorMessage(error, t('spellbook.forge.saveFailed'))
        const applied = applySaveError(entry, reqSeq, reqThreadId, message)
        if (!applied || activeThreadId !== reqThreadId) return
        render(workspace.view(), false)
      },
    )
  }

  function ensureDom(): CardDom | null {
    const host = root()
    if (!host) return null
    if (dom) return dom

    const ownerAvatar = createNode('span', 'msg-avatar is-owner')
    ownerAvatar.setAttribute('aria-hidden', 'true')
    ownerAvatar.append(createOwnerAvatarIcon(ownerAvatarSrc()))

    const userCmd = createNode('span', 'sf-cmd', '/spell')
    const userFocus = createNode('span', 'sf-user-focus')
    const userBody = createNode('div', 'body sf-user-body')
    userBody.append(userCmd, userFocus)
    const userMain = createNode('div', 'msg-main')
    userMain.append(userBody)
    const userRow = createNode('article', 'message user has-avatar sf-user-row')
    userRow.dataset.speaker = 'owner'
    userRow.append(ownerAvatar, userMain)

    const assistantAvatar = createNode('span', 'msg-avatar is-main')
    assistantAvatar.setAttribute('aria-hidden', 'true')
    assistantAvatar.append(createNode('span', 'agent-avatar-art'))

    const sigil = createNode('span', 'sf-sigil')
    sigil.setAttribute('aria-hidden', 'true')
    const statusTitle = createNode('strong', 'sf-status-title')
    statusTitle.setAttribute('role', 'status')
    statusTitle.setAttribute('aria-live', 'polite')
    const badge = createNode('span', 'sf-badge', '/spell')
    const dismissBtn = createNode('button', 'tool-icon sf-dismiss')
    dismissBtn.type = 'button'
    const closeIcon = makeIcon('close')
    if (closeIcon) dismissBtn.append(closeIcon)
    dismissBtn.addEventListener('click', handleDismiss)

    const titleGroup = createNode('div', 'sf-title-group')
    titleGroup.append(sigil, statusTitle, badge)
    const header = createNode('header', 'sf-header')
    header.append(titleGroup, dismissBtn)

    const shimmer = createNode('div', 'sf-progress')
    shimmer.setAttribute('aria-hidden', 'true')
    shimmer.append(createNode('span', 'sf-progress-bar'))
    const forgingHint = createNode('p', 'sf-hint')
    const forgingBlock = createNode('div', 'sf-forging')
    forgingBlock.append(shimmer, forgingHint)

    const savedIconWrap = createNode('span', 'sf-saved-icon')
    savedIconWrap.setAttribute('aria-hidden', 'true')
    const checkIcon = makeIcon('check')
    if (checkIcon) savedIconWrap.append(checkIcon)
    const savedText = createNode('p', 'sf-saved-text')
    const savedHead = createNode('div', 'sf-saved-head')
    savedHead.append(savedIconWrap, savedText)
    const savedHint = createNode('p', 'sf-hint')
    const savedBlock = createNode('div', 'sf-saved')
    savedBlock.setAttribute('role', 'status')
    savedBlock.setAttribute('aria-live', 'polite')
    savedBlock.append(savedHead, savedHint)

    const focusLabel = createNode('label', 'sf-field-label')
    focusLabel.htmlFor = 'sfFocusInput'
    const focusMeta = createNode('span', 'sf-meta')
    const focusHead = createNode('div', 'sf-field-head')
    focusHead.append(focusLabel, focusMeta)
    const focusInput = createNode('textarea', 'sf-textarea sf-focus-input')
    focusInput.id = 'sfFocusInput'
    focusInput.rows = 1
    focusInput.autocomplete = 'off'
    focusInput.addEventListener('input', () => {
      const entry = currentEntry()
      if (!entry) return
      updateInlineFocus(entry, focusInput.value)
      focusInput.removeAttribute('aria-invalid')
      if (dom) syncEntryControls(dom, entry, workspace.view())
    })
    focusInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault()
        handleReforge()
      }
    })
    const focusWrap = createNode('div', 'sf-field sf-focus-wrap')
    focusWrap.append(focusHead, focusInput)

    const cmdLabel = createNode('label', 'sf-field-label')
    cmdLabel.htmlFor = 'sfCmdInput'
    const cmdInput = createNode('input', 'sf-input is-slug')
    cmdInput.id = 'sfCmdInput'
    cmdInput.type = 'text'
    cmdInput.maxLength = limits.maxNameChars + 1
    cmdInput.autocomplete = 'off'
    cmdInput.spellcheck = false
    const cmdWrap = createNode('div', 'sf-slug-wrap')
    const cmdSlash = createNode('span', 'sf-slug-slash', '/')
    cmdSlash.setAttribute('aria-hidden', 'true')
    cmdWrap.append(cmdSlash, cmdInput)
    const cmdCol = createNode('div', 'sf-field')
    cmdCol.append(cmdLabel, cmdWrap)

    const hintLabel = createNode('label', 'sf-field-label')
    hintLabel.htmlFor = 'sfHintInput'
    const hintInput = createNode('input', 'sf-input')
    hintInput.id = 'sfHintInput'
    hintInput.type = 'text'
    hintInput.autocomplete = 'off'
    const hintCol = createNode('div', 'sf-field')
    hintCol.append(hintLabel, hintInput)

    const fieldRow = createNode('div', 'sf-field-row')
    fieldRow.append(cmdCol, hintCol)

    const bodyLabel = createNode('label', 'sf-field-label')
    bodyLabel.htmlFor = 'sfBodyInput'
    const meterBar = createNode('progress', 'sf-meter')
    meterBar.max = Math.max(1, limits.maxChars)
    meterBar.value = 0
    const meterText = createNode('span', 'sf-meta')
    const meterWrap = createNode('div', 'sf-meter-inline')
    meterWrap.append(meterBar, meterText)
    const bodyHead = createNode('div', 'sf-field-head')
    bodyHead.append(bodyLabel, meterWrap)
    const bodyInput = createNode('textarea', 'sf-textarea sf-body-input')
    bodyInput.id = 'sfBodyInput'
    bodyInput.rows = 4
    const bodyCol = createNode('div', 'sf-field')
    bodyCol.append(bodyHead, bodyInput)

    const onDraftInput = (): void => {
      const entry = currentEntry()
      if (!entry) return
      updateInlineDraft(entry, {
        cmd: cmdInput.value,
        hint: hintInput.value,
        body: bodyInput.value,
      })
      if (dom) {
        clearInvalid(dom)
        syncEntryControls(dom, entry, workspace.view())
      }
    }
    cmdInput.addEventListener('input', onDraftInput)
    hintInput.addEventListener('input', onDraftInput)
    bodyInput.addEventListener('input', onDraftInput)

    const catLabel = createNode('span', 'sf-field-label')
    const catButtons = {} as Record<SpellCategory, { btn: HTMLButtonElement; label: HTMLSpanElement }>
    const catGroup = createNode('div', 'sf-cat-picker')
    catGroup.setAttribute('role', 'group')
    for (const cat of SPELL_CATEGORIES as readonly SpellCategory[]) {
      const dot = createNode('span', 'sf-cat-dot')
      dot.setAttribute('aria-hidden', 'true')
      const label = createNode('span')
      const btn = createNode('button', 'sf-cat-opt sf-tone')
      btn.type = 'button'
      btn.dataset.cat = cat
      btn.setAttribute('aria-pressed', 'false')
      btn.append(dot, label)
      btn.addEventListener('click', () => {
        const entry = currentEntry()
        if (!entry || entry.phase !== 'ready' || entry.saving) return
        updateInlineDraft(entry, { category: cat })
        if (dom) {
          clearInvalid(dom)
          syncEntryControls(dom, entry, workspace.view())
        }
      })
      catButtons[cat] = { btn, label }
      catGroup.append(btn)
    }
    const catCol = createNode('div', 'sf-field')
    catCol.append(catLabel, catGroup)

    const fieldsWrap = createNode('div', 'sf-fields')
    fieldsWrap.append(fieldRow, bodyCol, catCol)

    const noticeBox = createNode('div', 'sf-note')
    noticeBox.setAttribute('role', 'status')
    noticeBox.hidden = true

    const errorBox = createNode('div', 'sf-error')
    errorBox.setAttribute('role', 'alert')
    errorBox.hidden = true

    const saveLabel = createNode('span')
    const saveBtn = createNode('button', 'cf-btn is-primary is-sm sf-save-btn')
    saveBtn.type = 'button'
    const saveIcon = makeIcon('check')
    if (saveIcon) saveBtn.append(saveIcon)
    saveBtn.append(saveLabel)
    saveBtn.addEventListener('click', handleSave)

    const reforgeLabel = createNode('span')
    const reforgeBtn = createNode('button', 'cf-btn is-ghost is-sm sf-reforge-btn')
    reforgeBtn.type = 'button'
    const reforgeIcon = makeIcon('refresh')
    if (reforgeIcon) reforgeBtn.append(reforgeIcon)
    reforgeBtn.append(reforgeLabel)
    reforgeBtn.addEventListener('click', handleReforge)

    const cancelLabel = createNode('span')
    const cancelBtn = createNode('button', 'cf-btn is-ghost is-sm sf-cancel-btn')
    cancelBtn.type = 'button'
    cancelBtn.append(cancelLabel)
    cancelBtn.addEventListener('click', handleCancel)

    const actionsRow = createNode('div', 'sf-actions')
    actionsRow.append(saveBtn, reforgeBtn, cancelBtn)

    const card = createNode('div', 'sf-card sf-tone')
    card.append(header, forgingBlock, savedBlock, focusWrap, fieldsWrap, noticeBox, errorBox, actionsRow)

    const assistantMain = createNode('div', 'msg-main')
    assistantMain.append(card)
    const assistantRow = createNode('article', 'message has-avatar sf-assistant-row')
    assistantRow.dataset.speaker = 'main'
    assistantRow.append(assistantAvatar, assistantMain)

    host.replaceChildren(userRow, assistantRow)

    const ui: CardDom = {
      userRow,
      userFocus,
      assistantRow,
      assistantAvatar,
      card,
      sigil,
      statusTitle,
      badge,
      dismissBtn,
      forgingBlock,
      forgingHint,
      savedBlock,
      savedText,
      savedHint,
      focusWrap,
      focusLabel,
      focusInput,
      focusMeta,
      fieldsWrap,
      cmdLabel,
      cmdInput,
      hintLabel,
      hintInput,
      bodyLabel,
      meterBar,
      meterText,
      bodyInput,
      catLabel,
      catGroup,
      catButtons,
      noticeBox,
      errorBox,
      actionsRow,
      saveBtn,
      saveLabel,
      reforgeBtn,
      reforgeLabel,
      cancelBtn,
      cancelLabel,
      renderedEntryId: '',
      renderedAvatar: '',
      renderedSigil: '',
    }
    dom = ui
    syncLabels(ui)
    return ui
  }

  function render(view: WorkViewLike, forceInputs: boolean): void {
    const host = root()
    if (!host) return
    const entry = currentEntry()
    if (!entry || entry.phase === 'cancelled' || view?.thread?.isDraft) {
      host.hidden = true
      return
    }
    const ui = ensureDom()
    if (!ui) return
    host.hidden = false
    syncAvatarLayout(host)
    syncLabels(ui)
    const avatar = resolveThreadAvatar(entry.threadId)
    if (ui.renderedAvatar !== avatar) {
      ui.renderedAvatar = avatar
      ui.assistantAvatar.dataset.character = avatar
    }
    if (forceInputs || ui.renderedEntryId !== entry.id) {
      ui.renderedEntryId = entry.id
      syncInputValues(ui, entry)
    }
    syncEntryControls(ui, entry, view)
  }

  function start(focus = ''): InlineSpellStartResult {
    if (disposed) return { ok: false, error: t('spellbook.inline.unavailable') }
    const view = workspace.view()
    const eligibility = canStartInlineSpell(view, typeof workspace.spells === 'function')
    if (!eligibility.ok) {
      return {
        ok: false,
        error: t(eligibility.reason === 'noHistory' ? 'spellbook.forge.sourceNoHistory' : 'spellbook.inline.unavailable'),
      }
    }
    const existing = entries.get(eligibility.threadId)
    const conflict = checkStartConflict(existing)
    if (conflict.blocked) {
      const host = root()
      if (host && !host.hidden) scrollToInteraction(host)
      return {
        ok: false,
        error: t(conflict.reason === 'busy' ? 'spellbook.inline.busy' : 'spellbook.inline.activeDraft'),
      }
    }
    activeThreadId = eligibility.threadId
    const entry = createInlineSpellEntry(
      `sf-${++entryCounter}`,
      eligibility.threadId,
      typeof focus === 'string' ? focus : '',
      eligibility.title,
      ++globalSeq,
    )
    entries.set(eligibility.threadId, entry)
    render(view, true)
    const host = root()
    if (host) scrollToInteraction(host)
    refreshListInBackground()
    runForgeRequest(entry, buildInitialForgeRequest(entry))
    return { ok: true }
  }

  function sync(view: WorkViewLike = workspace.view()): void {
    if (disposed) return
    pruneRemovedThreads(entries, view?.state?.threads)
    const nextThreadId = view?.thread?.id || ''
    if (nextThreadId !== activeThreadId) {
      const prev = activeThreadId ? entries.get(activeThreadId) : undefined
      if (prev && (prev.phase === 'saved' || prev.phase === 'cancelled')) {
        entries.delete(activeThreadId)
      }
      activeThreadId = nextThreadId
      if (dom) dom.renderedEntryId = ''
    }
    render(view, false)
  }

  const offLocale = onLocaleChange(() => {
    if (!disposed) render(workspace.view(), false)
  })

  function dispose(): void {
    disposed = true
    offLocale?.()
    globalSeq += 1
    listSeq += 1
    entries.clear()
    dom = null
    const host = root()
    if (host) host.hidden = true
  }

  return { start, sync, dispose }
}
