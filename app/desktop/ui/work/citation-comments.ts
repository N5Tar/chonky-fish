// T3 Code AssistantCitationChip and AssistantCitationCommentEditor (MIT).
import { resolveAssistantCitationRange } from './algorithms/assistant-selection.ts'
import type { DraftCitation } from '../../work/composer-types.ts'
import type { CitationAnchor } from './timeline-types.ts'
import type { DictationController } from './dictation.ts'

declare const __WORK_COMPOSER__: {
  readonly citationCommentChars: number
}

export interface CitationCommentTarget {
  readonly citation: DraftCitation
  readonly anchor?: CitationAnchor
  readonly chip: Element | null
  readonly save: (comment: string) => boolean
  readonly cancel: () => void
}

export interface CitationCommentsOptions {
  readonly speech: DictationController
  readonly submit: (alternate?: boolean) => void
  readonly focus: () => void
  readonly refresh: () => void
}

export interface CitationCommentsController {
  open(target: CitationCommentTarget): void
  reset(): void
  flush(): boolean
  readonly invalid: boolean
}

const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

export function citationComments({ speech, submit, focus, refresh }: CitationCommentsOptions): CitationCommentsController {
  const popup = get<HTMLElement>('citationComment')
  const input = popup.querySelector('textarea')!
  const status = popup.querySelector<HTMLElement>('[role=status]')!
  const mic = get<HTMLButtonElement>('citationVoice')
  const feed = get<HTMLElement>('feed')
  const limit = __WORK_COMPOSER__.citationCommentChars
  const save = get<HTMLButtonElement>('saveCitation')
  let current: CitationCommentTarget | null = null
  let anchor: CitationAnchor | null = null
  let problem = ''

  function notice(text: string): void {
    status.hidden = !text && !problem
    status.textContent = problem || text
  }

  function validation(error: string): boolean {
    const changed = Boolean(error) !== Boolean(problem)
    problem = error
    input.setAttribute('aria-invalid', String(Boolean(problem)))
    save.disabled = Boolean(problem)
    notice('')
    if (changed) refresh()
    return !problem
  }

  // Keep a reversible draft while the popup owns focus. Native quit/close
  // can flush the page without a pointer or focus change.
  function commit(): boolean {
    if (!current) return true
    if (input.value.length > limit) return validation('批注最多可输入 ' + limit + ' 个字符，请缩短后保存。')
    if (!current.save(input.value.trim())) return validation('草稿过长，请精简批注。')
    return validation('')
  }

  input.addEventListener('input', event => { if (!(event as InputEvent).isComposing) commit() })
  input.addEventListener('compositionend', commit)

  function place(): void {
    if (!current) return
    const rects = anchor?.source.isConnected && !anchor.range.collapsed ? anchor.range.getClientRects() : null
    const last = rects?.[rects.length - 1]
    const bounds = feed.getBoundingClientRect()
    const nearSource = Boolean(last && last.top < bounds.bottom && last.bottom > bounds.top)
    const rect = nearSource && last ? last : current.chip?.getBoundingClientRect()
    if (!rect) return
    const width = popup.offsetWidth
    const height = popup.offsetHeight
    const right = nearSource && anchor ? Math.min(rect.right, anchor.source.getBoundingClientRect().right) : rect.right
    const above = rect.top - height - 6
    const below = rect.bottom + 6
    const top = (nearSource ? below + height > innerHeight - 8 : above > 8) ? above : below
    popup.style.left = Math.max(8, Math.min(right - width, innerWidth - width - 8)) + 'px'
    popup.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px'
  }

  new ResizeObserver(place).observe(popup)
  feed.addEventListener('scroll', place, true)
  window.addEventListener('resize', place)

  function reset(): void {
    if (!current) return
    current = null
    anchor = null
    popup.hidden = true
    input.value = ''
    CSS.highlights?.delete('fish-citing')
    if (speech.phase) speech.cancel?.()
    validation('')
  }

  function close(cancel: boolean, send = false, restore = true): boolean | undefined {
    if (!current) return undefined
    if (!cancel && speech.finish?.(() => close(false, send, restore))) return undefined
    if (!cancel && !commit()) {
      input.focus({ preventScroll: true })
      return undefined
    }
    const action = current
    reset()
    if (cancel) action.cancel()
    if (restore) focus()
    if (send) submit()
    return true
  }

  function open(target: CitationCommentTarget): void {
    current = target
    const { citation } = current
    anchor = target.anchor ?? null
    if (!anchor) {
      const source = [...feed.querySelectorAll<HTMLElement>('[data-assistant-citation-source]')].find(el =>
        el.dataset.assistantCitationSource === citation.messageId)
      const range = source && resolveAssistantCitationRange(source, citation)
      if (source && range) anchor = { source, range }
    }
    if (anchor && typeof Highlight !== 'undefined' && CSS.highlights) {
      CSS.highlights.set('fish-citing', new Highlight(anchor.range))
    }
    notice('')
    input.value = citation.comment || ''
    popup.hidden = false
    place()
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
    input.scrollTop = input.scrollHeight
  }

  if (speech.start) {
    mic.hidden = false
    const icon = get<HTMLElement>('dictate').querySelector('svg')
    if (icon) mic.append(icon.cloneNode(true))
    mic.onclick = () => speech.start?.(input, mic, notice)
  }
  get<HTMLButtonElement>('discardCitation').onclick = () => close(true)
  save.onclick = () => close(false)

  popup.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    if (event.key === 'Escape') {
      event.preventDefault()
      close(true)
    } else if (event.key === 'Enter' && event.target === input && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) close(false, event.metaKey || event.ctrlKey)
    } else if (event.code === 'KeyD' && event.metaKey && event.shiftKey && !mic.hidden) {
      event.preventDefault()
      if (!event.repeat) mic.click()
    }
  })

  function outside(event: Event): void {
    if (!current || (event.target instanceof Node && popup.contains(event.target))) return
    if (!close(false, false, false)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }

  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside, true)
  // WebKit can deliver a click even when pointerdown was cancelled.
  document.addEventListener('click', outside, true)

  return {
    open,
    reset,
    flush: () => !current || (!speech.phase && commit()),
    get invalid() { return Boolean(problem) },
  }
}
