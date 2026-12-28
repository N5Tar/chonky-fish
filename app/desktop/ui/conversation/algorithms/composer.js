export function isComposingEvent(event, composing = false) {
  return Boolean(composing || event?.isComposing || event?.keyCode === 229)
}

export function classifyComposerKeydown(event, { composing = false, busy = false, readOnly = false } = {}) {
  if (!event || event.defaultPrevented || isComposingEvent(event, composing)) {
    return { action: 'ignore', alternate: false, preventDefault: false }
  }
  if (event.altKey || event.ctrlKey || event.shiftKey) {
    return { action: 'ignore', alternate: false, preventDefault: false }
  }
  if (event.metaKey && String(event.key || '').toLowerCase() === 's') {
    return { action: 'save', alternate: false, preventDefault: true, repeat: Boolean(event.repeat) }
  }
  if (event.key === 'Enter') {
    return {
      action: 'submit',
      alternate: Boolean(event.metaKey),
      repeat: Boolean(event.repeat),
      preventDefault: Boolean(event.repeat || busy || readOnly),
    }
  }
  return { action: 'ignore', alternate: false, preventDefault: false }
}

export function willPasteOverflow({ value = '', selectionStart = 0, selectionEnd = 0, maxLength = -1 }, text = '') {
  if (!(maxLength >= 0)) return false
  return value.length + text.length - (selectionEnd - selectionStart) > maxLength
}

export function shouldClearDraftAfterSend(currentDraft, submittedDraft) {
  return currentDraft === submittedDraft
}

export function resolveComposerButtonState({ running = false, canSend = false, sending = false, disabled = false, showStop = true } = {}) {
  const showSend = !running || canSend
  return {
    showSend,
    sendDisabled: Boolean(disabled || sending || !canSend),
    showStop: Boolean(showStop && running && !showSend),
    stopDisabled: Boolean(disabled),
  }
}
