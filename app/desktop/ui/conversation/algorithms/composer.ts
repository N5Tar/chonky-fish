export interface ComposerKeyEventLike {
  readonly defaultPrevented?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly key?: string
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  readonly repeat?: boolean
}

export interface ClassifyComposerKeydownOptions {
  readonly composing?: boolean
  readonly busy?: boolean
  readonly readOnly?: boolean
}

export type ComposerKeydownDecision =
  | { readonly action: 'ignore'; readonly alternate: false; readonly preventDefault: false }
  | { readonly action: 'save'; readonly alternate: false; readonly preventDefault: true; readonly repeat: boolean }
  | { readonly action: 'submit'; readonly alternate: boolean; readonly repeat: boolean; readonly preventDefault: boolean }

export interface PasteOverflowTarget {
  readonly value?: string
  readonly selectionStart?: number | null
  readonly selectionEnd?: number | null
  readonly maxLength?: number
}

export interface ComposerButtonStateInput {
  readonly running?: boolean
  readonly canSend?: boolean
  readonly sending?: boolean
  readonly disabled?: boolean
  readonly showStop?: boolean
}

export interface ComposerButtonState {
  readonly showSend: boolean
  readonly sendDisabled: boolean
  readonly showStop: boolean
  readonly stopDisabled: boolean
}

const IGNORE_DECISION: ComposerKeydownDecision = { action: 'ignore', alternate: false, preventDefault: false }

export function isComposingEvent(event?: ComposerKeyEventLike | null, composing = false): boolean {
  return Boolean(composing || event?.isComposing || event?.keyCode === 229)
}

export function classifyComposerKeydown(
  event?: ComposerKeyEventLike | null,
  { composing = false, busy = false, readOnly = false }: ClassifyComposerKeydownOptions = {},
): ComposerKeydownDecision {
  if (!event || event.defaultPrevented || isComposingEvent(event, composing)) return IGNORE_DECISION
  if (event.altKey || event.ctrlKey || event.shiftKey) return IGNORE_DECISION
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
  return IGNORE_DECISION
}

export function willPasteOverflow(
  { value = '', selectionStart = 0, selectionEnd = 0, maxLength = -1 }: PasteOverflowTarget,
  text = '',
): boolean {
  if (!(maxLength >= 0)) return false
  const start = selectionStart ?? 0
  const end = selectionEnd ?? 0
  return value.length + text.length - (end - start) > maxLength
}

export function shouldClearDraftAfterSend(currentDraft: string, submittedDraft: string): boolean {
  return currentDraft === submittedDraft
}

export function resolveComposerButtonState({
  running = false,
  canSend = false,
  sending = false,
  disabled = false,
  showStop = true,
}: ComposerButtonStateInput = {}): ComposerButtonState {
  const showSend = !running || canSend
  return {
    showSend,
    sendDisabled: Boolean(disabled || sending || !canSend),
    showStop: Boolean(showStop && running && !showSend),
    stopDisabled: Boolean(disabled),
  }
}
