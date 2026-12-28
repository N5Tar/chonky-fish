import { t } from '../i18n.js'
import { classifyComposerKeydown, resolveComposerButtonState, willPasteOverflow } from './algorithms/composer.js'
export { shouldClearDraftAfterSend, resolveComposerButtonState } from './algorithms/composer.js'

function createEl(tag, className = '', attrs = {}) {
  const el = document.createElement(tag)
  if (className) el.className = className
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null && value !== false) {
      el.setAttribute(key, value === true ? '' : String(value))
    }
  }
  return el
}

function createIcon(pathMarkup, viewBox = '0 0 24 24') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  const node = document.createElementNS(svg.namespaceURI, pathMarkup.tag)
  for (const [k, v] of Object.entries(pathMarkup.attrs)) node.setAttribute(k, v)
  svg.append(node)
  return svg
}

export function fitTextarea(editor) {
  if (!editor || !editor.offsetWidth) return
  const top = editor.scrollTop
  editor.style.height = 'auto'
  editor.style.height = editor.scrollHeight + 'px'
  editor.scrollTop = top
}

export function observeTextareaWidth(target, editor) {
  if (typeof ResizeObserver === 'undefined' || !target || !editor) return () => {}
  let width
  const observer = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === width) return
    width = entry.contentRect.width
    fitTextarea(editor)
  })
  observer.observe(target)
  return () => observer.disconnect()
}

export function bindComposerInteractions(editor, {
  onInput,
  onSave,
  onSubmit,
  onBlur,
  onPasteOverflow,
  onCompositionChange,
  shouldPreventEnter = () => false,
  autoFit = true,
} = {}) {
  let composing = false

  const handleInput = event => {
    if (autoFit) fitTextarea(editor)
    onInput?.(event)
  }
  const handleCompositionStart = () => {
    composing = true
    onCompositionChange?.(true)
  }
  const handleCompositionEnd = () => {
    composing = false
    onCompositionChange?.(false)
  }
  const handleBlur = event => {
    onBlur?.(event)
  }
  const handlePaste = event => {
    if (event.defaultPrevented) return
    const text = event.clipboardData?.getData('text/plain') || ''
    if (!willPasteOverflow(event.currentTarget, text)) return
    event.preventDefault()
    onPasteOverflow?.(event.currentTarget.maxLength, event)
  }
  const handleKeydown = event => {
    const decision = classifyComposerKeydown(event, {
      composing,
      busy: shouldPreventEnter(event),
      readOnly: Boolean(event.currentTarget?.readOnly),
    })
    if (decision.action === 'ignore') return
    if (decision.preventDefault) event.preventDefault()
    if (decision.action === 'save') {
      if (!decision.repeat) onSave?.(event)
    } else if (decision.action === 'submit') {
      if (!decision.repeat) onSubmit?.(decision.alternate, event)
    }
  }

  editor.addEventListener('input', handleInput)
  editor.addEventListener('compositionstart', handleCompositionStart)
  editor.addEventListener('compositionend', handleCompositionEnd)
  editor.addEventListener('blur', handleBlur)
  editor.addEventListener('paste', handlePaste)
  editor.addEventListener('keydown', handleKeydown)

  return {
    fit: () => fitTextarea(editor),
    isComposing: () => composing,
    dispose() {
      editor.removeEventListener('input', handleInput)
      editor.removeEventListener('compositionstart', handleCompositionStart)
      editor.removeEventListener('compositionend', handleCompositionEnd)
      editor.removeEventListener('blur', handleBlur)
      editor.removeEventListener('paste', handlePaste)
      editor.removeEventListener('keydown', handleKeydown)
    },
  }
}

export function applyComposerButtonState(sendButton, stopButton, state) {
  const next = resolveComposerButtonState(state)
  if (sendButton) {
    sendButton.hidden = !next.showSend
    sendButton.disabled = next.sendDisabled
  }
  if (stopButton) {
    stopButton.hidden = !next.showStop
    stopButton.disabled = next.stopDisabled
  }
  return next
}

/**
 * Create a standalone shared composer DOM tree (pure DOM nodes, no workbench globals).
 * Consumers can mount it directly and plug optional toolbar controls into toolsStart/toolsEnd.
 */
export function createComposerElement({
  inputId,
  placeholder = t('conversation.placeholder'),
  ariaLabel = t('conversation.inputLabel'),
  maxLength,
  showStop = true,
  sendLabel = t('composer.send'),
  stopLabel = t('composer.stop'),
  toolsStart = [],
  toolsEnd = [],
} = {}) {
  const root = createEl('footer', 'composer cf-conv-composer')
  const card = createEl('div', 'cf-card cf-conv-card')
  const box = createEl('div', 'cf-conv-box')
  const textarea = createEl('textarea', 'cf-conv-draft', {
    id: inputId,
    rows: '1',
    'aria-label': ariaLabel,
    placeholder,
    maxlength: maxLength,
    spellcheck: 'false',
    autocomplete: 'off',
    autocorrect: 'off',
    autocapitalize: 'off',
  })
  const notice = createEl('div', 'cf-conv-notice', { role: 'status', hidden: true })
  const tools = createEl('div', 'tools cf-conv-tools')
  const sendButton = createEl('button', 'cf-btn is-primary cf-conv-send', {
    type: 'button',
    'aria-label': sendLabel,
    'aria-keyshortcuts': 'Enter Meta+Enter',
    title: t('composer.sendTitle', { primary: sendLabel }),
    disabled: true,
  })
  sendButton.append(createIcon({ tag: 'path', attrs: { d: 'M12 20V4m-7 7 7-7 7 7' } }))
  const stopButton = showStop
    ? createEl('button', 'cf-btn is-primary cf-conv-stop', {
      type: 'button',
      'aria-label': stopLabel,
      title: stopLabel,
      hidden: true,
    })
    : null
  if (stopButton) {
    stopButton.append(createIcon({ tag: 'rect', attrs: { x: '5', y: '5', width: '14', height: '14', rx: '2', fill: 'currentColor' } }))
  }
  tools.append(...toolsStart, ...toolsEnd, sendButton, ...(stopButton ? [stopButton] : []))
  box.append(textarea, notice, tools)
  card.append(box)
  root.append(card)
  return {
    root,
    card,
    box,
    textarea,
    notice,
    tools,
    sendButton,
    stopButton,
    setNotice(text, problem = false) {
      notice.hidden = !text
      notice.classList.toggle('problem', Boolean(problem))
      notice.textContent = text || ''
    },
    setButtons(state) {
      return applyComposerButtonState(sendButton, stopButton, { ...state, showStop })
    },
  }
}
