import { voiceBars } from './algorithms/voice-level.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'
import { breakSentences, segmentPrefix, stripSegmentPrefix } from './algorithms/dictation.ts'
import type { SegmentPrefix } from './algorithms/dictation.ts'

declare const __WORK_COMPOSER__: {
  readonly holdThresholdMs: number
  readonly finalTimeoutSeconds: number
}

export type DictationPhase = 'preparing' | 'recording' | 'transcribing'
export type DictationNotice = (text: string, error?: boolean) => void

export interface DictationPort {
  postMessage(message: { readonly action: 'start' | 'stop' | 'cancel'; readonly id: string }): Promise<unknown>
}

export interface SpeechEventPayload {
  readonly id: string
  readonly phase: 'level' | 'error' | 'cancelled' | 'partial' | 'segment' | 'recording' | 'transcribing' | 'final'
  readonly text?: string
  readonly level?: number
}

export interface DictationWorkspaceView {
  readonly state: {
    readonly textGeneration?: {
      readonly cleanup?: boolean
    }
  }
  readonly thread?: {
    readonly id: string
    readonly provider?: string
    readonly projectId?: string
  } | null
}

export interface DictationWorkspace {
  view(): DictationWorkspaceView
  providers(input: {
    readonly action: 'textGenerators'
    readonly op: 'speech'
    readonly threadId: string
    readonly provider: string | undefined
    readonly projectId: string | undefined
    readonly text: string
  }): Promise<{ readonly text?: string }>
}

export interface DictationDraftEditor {
  selection(): { readonly start: number; readonly end: number }
  focus(): void
  replace(text: string, start: number, end: number): boolean
  preview?(text: string | null, start: number, end: number): boolean
}

export interface DictationOptions {
  readonly editor: HTMLTextAreaElement
  readonly button: HTMLButtonElement
  readonly refresh: () => void
  readonly notice: DictationNotice
  readonly submit: (alternate?: boolean) => void
  readonly workspace: DictationWorkspace
  readonly draftEditor: () => DictationDraftEditor
  readonly fit?: () => void
}

export interface DictationController {
  start?(target?: HTMLTextAreaElement, trigger?: HTMLButtonElement, status?: DictationNotice): void
  cancel?(): void
  stop?(submitAfter?: boolean, alternate?: boolean): void
  readonly phase?: DictationPhase
  displayText?(draft: string): string
  finish?(callback: () => void): boolean
}

interface DictationTake {
  readonly id: string
  readonly origin: number
  phase: DictationPhase
  start: number
  end: number
  original: string
  partial?: string
  partialPrefix?: SegmentPrefix
  displayed?: string
  hasSegment?: boolean
  completing?: boolean
  timeout?: ReturnType<typeof setTimeout>
  released?: boolean
  submitAfter?: boolean
  alternate?: boolean
  finish?: () => void
}

interface SpeechWindow {
  workSpeechEvent?: (event: SpeechEventPayload) => Promise<void>
  readonly devicePixelRatio?: number
}

const speechWindow = (): SpeechWindow => window

function errorMessage(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message
  }
  return fallback
}

function levelLine(canvas: HTMLCanvasElement): (level: number | null | undefined) => void {
  const context = canvas.getContext('2d')
  const history: number[] = []
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  return level => {
    if (level == null) history.length = 0
    else history.push(level)
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (!width || !context) return
    const scale = speechWindow().devicePixelRatio || 1
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    context.setTransform(scale, 0, 0, scale, 0, 0)
    context.fillStyle = getComputedStyle(canvas).color
    const bars = voiceBars(history, width, height, reduced.matches)
    if (history.length > bars.length) history.splice(0, history.length - bars.length)
    for (const { x, y, size, opacity } of bars) {
      context.globalAlpha = opacity
      context.beginPath()
      context.roundRect(x, y, 2, size, 1)
      context.fill()
    }
  }
}

// A message or comment can be smaller than a recording. Keep the complete
// transcript available locally without silently creating an attachment.
function showTranscript(text: string): void {
  const dialog = document.createElement('dialog')
  dialog.className = 'dictation-overflow'
  dialog.setAttribute('aria-label', '完整听写文字')
  const label = document.createElement('p')
  label.textContent = '输入框放不下全部文字，原草稿已保留。请先复制听写全文，关闭后这份副本会清除。'
  const transcript = document.createElement('textarea')
  transcript.setAttribute('aria-label', '听写全文')
  transcript.value = text
  const select = document.createElement('button')
  select.textContent = '全选文字'
  select.onclick = () => { transcript.focus(); transcript.select() }
  const close = document.createElement('button')
  close.textContent = '关闭并清除副本'
  close.onclick = () => dialog.close()
  dialog.oncancel = event => event.preventDefault()
  dialog.onclose = () => dialog.remove()
  dialog.append(label, transcript, select, close)
  document.body.append(dialog)
  dialog.showModal()
  transcript.select()
}

// Partial hypotheses are reversible views of the original selection. Only the
// completed take publishes an input event or a draft edit.
export function createDictation(
  port: DictationPort | undefined,
  { editor: draft, button: mic, refresh, notice: inform, submit, workspace, draftEditor, fit }: DictationOptions,
): DictationController {
  let editor = draft
  let button = mic
  let notice = inform
  let take: DictationTake | null = null
  let held: { readonly take: DictationTake; readonly time: number } | null = null
  button.hidden = !port
  if (!port) return {}
  const activePort = port
  button.setAttribute('aria-keyshortcuts', 'Meta+Shift+D')
  const meter = document.getElementById('voiceLevel') as HTMLCanvasElement
  const draw = levelLine(meter)
  const icon = button.querySelector('svg')
  const stopSource = document.querySelector('#cancel svg')
  const stopIcon = stopSource ? stopSource.cloneNode(true) : document.createElement('span')
  const labels: Record<DictationPhase | 'idle', string> = {
    preparing: '正在准备语音输入…',
    recording: '停止录音并保留文字（Esc 取消）',
    transcribing: '正在转写…',
    idle: '语音输入（' + shortcutLabel('⌘⇧D') + '，按住说话或轻按切换）',
  }

  function showStatus(): void {
    const phase: DictationPhase | 'idle' = take?.phase || 'idle'
    if (!take) notice('')
    else notice(phase === 'recording' ? '正在听写 · 点击停止保留文字 · Esc 取消' : labels[phase])
  }

  function paint(): void {
    const phase: DictationPhase | 'idle' = take?.phase || 'idle'
    meter.hidden = phase !== 'recording' || editor !== draft
    if (!meter.hidden) draw(null)
    button.dataset.phase = phase
    button.title = labels[phase]
    button.setAttribute('aria-label', labels[phase])
    button.setAttribute('aria-busy', String(phase === 'preparing' || phase === 'transcribing'))
    button.replaceChildren(
      phase === 'idle' && icon ? icon.cloneNode(true) : phase === 'recording' ? stopIcon : document.createElement('span'),
    )
    editor.readOnly = !!take
    showStatus()
  }

  function applySegmentPrefix(saved: DictationTake, text: string): { readonly text: string; readonly prefix: SegmentPrefix } {
    const prefix = segmentPrefix(saved.original, saved.start, Boolean(saved.hasSegment), text)
    return { text: prefix + text, prefix }
  }

  function fits(target: HTMLTextAreaElement, saved: DictationTake, value: string, from = saved.start): boolean {
    return target.maxLength < 0 || value.length + saved.original.length - (saved.end - from) <= target.maxLength
  }

  function publish(target: HTMLTextAreaElement, text: string, start: number, end: number): boolean {
    if (target === draft) return draftEditor().replace(text, start, end)
    target.setRangeText(text, start, end, 'end')
    target.dispatchEvent(new Event('input', { bubbles: true }))
    target.focus({ preventScroll: true })
    return true
  }

  function clearPreview(saved: DictationTake): void {
    if (!saved.partial) return
    if (editor === draft) draftEditor().preview?.(null, saved.start, saved.end)
    if (editor.value === saved.displayed) {
      editor.value = saved.original
      editor.setSelectionRange(saved.start, saved.end)
      if (editor === draft) fit?.()
    }
  }

  function preview(saved: DictationTake, text: string, prefix: SegmentPrefix = ''): boolean {
    if (!text.trim() || saved.partial === text || editor.value !== (saved.displayed ?? saved.original)) return false
    const { original, start, end } = saved
    saved.partial = text
    saved.partialPrefix = prefix
    if (editor === draft && draftEditor().preview?.(text, start, end)) return true
    editor.setRangeText(text, start, editor.value.length - (original.length - end), 'end')
    saved.displayed = editor.value
    if (editor === draft) fit?.()
    if (end === original.length) editor.scrollTop = editor.scrollHeight
    return true
  }

  function end(message = ''): void {
    const saved = take
    take = null
    clearTimeout(saved?.timeout)
    if (saved) clearPreview(saved)
    paint()
    if (message) notice(message, true)
    editor = draft
    button = mic
    notice = inform
    refresh()
  }

  function commitSegment(saved: DictationTake, text: string | undefined): boolean {
    const target = editor
    if (target.value !== (saved.displayed ?? saved.original)) return false
    const usePreview = !text?.trim()
    const rawText = usePreview ? stripSegmentPrefix(saved.partial, saved.partialPrefix) : text
    if (!rawText?.trim()) return false
    const inserted = usePreview ? saved.partial! : applySegmentPrefix(saved, rawText).text
    if (!fits(target, saved, inserted)) {
      send('cancel')
      end()
      showTranscript(rawText)
      return false
    }
    const cleared = Boolean(saved.partial && target === draft && draftEditor().preview?.(null, saved.start, saved.end))
    const replaceEnd = cleared ? saved.end : target.value.length - (saved.original.length - saved.end)
    if (!publish(target, inserted, saved.start, replaceEnd)) {
      if (cleared) {
        saved.partial = undefined
        saved.partialPrefix = undefined
        saved.displayed = undefined
      }
      send('cancel')
      end()
      showTranscript(rawText)
      return false
    }
    saved.start += inserted.length
    saved.end = saved.start
    saved.original = target.value
    saved.partial = undefined
    saved.partialPrefix = undefined
    saved.displayed = undefined
    saved.hasSegment = true
    if (saved.end === saved.original.length) target.scrollTop = target.scrollHeight
    showStatus()
    return true
  }

  function awaitFinal(saved: DictationTake): void {
    if (saved.timeout !== undefined) return
    saved.timeout = setTimeout(() => {
      if (take !== saved || saved.completing) return
      send('cancel')
      void speechWindow().workSpeechEvent?.({ id: saved.id, phase: 'error', text: '等待语音转写超时，请重试。' })
    }, __WORK_COMPOSER__.finalTimeoutSeconds * 1000 + 500)
  }

  function send(action: 'start' | 'stop' | 'cancel'): void {
    if (!take) return
    const id = take.id
    activePort.postMessage({ action, id }).catch(error => {
      if (id !== take?.id || take.completing) return
      if (action === 'stop') {
        void speechWindow().workSpeechEvent?.({ id, phase: 'error', text: errorMessage(error, '停止听写失败。') })
      } else end(errorMessage(error, '无法启动语音输入。'))
    })
  }

  function cancel(): void {
    if (!take) return
    send('cancel')
    end()
  }

  function stop(submitAfter = false, alternate = false): void {
    if (take?.phase !== 'recording' || take.completing) return
    take.phase = 'transcribing'
    take.submitAfter = submitAfter
    take.alternate = alternate
    awaitFinal(take)
    paint()
    refresh()
    send('stop')
  }

  function start(target = draft, trigger = mic, status = inform): void {
    if (take) return stop()
    editor = target
    button = trigger
    notice = status
    held = null
    const raw = editor === draft ? draftEditor().selection() : { start: editor.selectionStart, end: editor.selectionEnd }
    const length = editor.value.length
    const start = Math.max(0, Math.min(raw.start, length))
    const end = Math.max(start, Math.min(raw.end, length))
    if (editor === draft) draftEditor().focus()
    else editor.focus({ preventScroll: true })
    take = { id: crypto.randomUUID(), origin: start, phase: 'preparing', start, end, original: editor.value }
    paint()
    refresh()
    send('start')
  }

  mic.onclick = () => start()
  speechWindow().workSpeechEvent = async ({ id, phase, text, level }) => {
    if (!take || take.id !== id || take.completing) return
    if (phase === 'level') {
      if (take.phase === 'recording' && editor === draft) draw(level)
      return
    }
    if (phase === 'error' && !take.partial && !take.hasSegment) return end(text || '语音识别失败。')
    if (phase === 'cancelled' && !take.partial && !take.hasSegment) return end()
    if (phase === 'partial') {
      if (take.phase !== 'preparing' && text?.trim()) {
        const spaced = applySegmentPrefix(take, text)
        preview(take, spaced.text, spaced.prefix)
      }
      return
    }
    if (phase === 'segment') {
      if (take.phase !== 'preparing') commitSegment(take, text)
      return
    }
    if (phase === 'recording' || phase === 'transcribing') {
      if (phase === 'recording' && take.phase === 'transcribing') return
      take.phase = phase
      if (phase === 'transcribing') awaitFinal(take)
      if (phase === 'recording' && take.released) return stop()
      paint()
      refresh()
      return
    }
    if (phase !== 'final' && phase !== 'error' && phase !== 'cancelled') return
    const saved = take
    saved.completing = true
    clearTimeout(saved.timeout)
    const target = editor
    const warn = notice
    const hasText = Boolean(text?.trim())
    const rawPartial = stripSegmentPrefix(saved.partial, saved.partialPrefix)
    const truncated = Boolean(
      hasText && rawPartial && rawPartial.length > text!.length &&
        (rawPartial.endsWith(text!) || rawPartial.startsWith(text!)),
    )
    const emptyTail = phase === 'final' && !hasText && Boolean(saved.hasSegment) && !saved.partial
    const recovered = phase !== 'final' || (!emptyTail && !hasText) || truncated
    let rawFinal = recovered ? undefined : hasText ? text : undefined
    let spacedFinal = recovered
      ? (saved.partial ? { text: saved.partial, prefix: saved.partialPrefix ?? '' } : undefined)
      : (rawFinal ? applySegmentPrefix(saved, rawFinal) : undefined)
    if (spacedFinal) preview(saved, spacedFinal.text, spacedFinal.prefix)
    const { state, thread } = workspace.view()
    if (!recovered && state.textGeneration?.cleanup && thread && rawFinal && spacedFinal && fits(target, saved, spacedFinal.text)) {
      notice('正在整理转写文本…')
      try {
        const result = await workspace.providers({
          action: 'textGenerators',
          op: 'speech',
          threadId: thread.id,
          provider: thread.provider,
          projectId: thread.projectId,
          text: rawFinal,
        })
        if (result.text?.trim()) {
          const cleaned = applySegmentPrefix(saved, result.text)
          if (fits(target, saved, cleaned.text) && !(
            result.text.length < rawFinal.length && (rawFinal.endsWith(result.text) || rawFinal.startsWith(result.text))
          )) {
            rawFinal = result.text
            spacedFinal = cleaned
          }
        }
      } catch { /* Preserve the original transcript on failure. */ }
      if (take !== saved || workspace.view().thread?.id !== thread.id) return
    }
    end()
    if (target.value !== saved.original) return
    const rawTake = saved.original.slice(saved.origin, saved.start) + (spacedFinal?.text ?? '')
    const formatted = phase === 'final' ? breakSentences(rawTake) : rawTake
    const didFormat = formatted !== rawTake &&
      fits(target, saved, formatted, saved.origin) &&
      publish(target, formatted, saved.origin, saved.end)
    if (!didFormat) {
      if (spacedFinal) {
        const overflowText = rawFinal ?? stripSegmentPrefix(spacedFinal.text, spacedFinal.prefix)!
        if (!fits(target, saved, spacedFinal.text)) return showTranscript(overflowText)
        if (!publish(target, spacedFinal.text, saved.start, saved.end)) return showTranscript(overflowText)
      } else if (!saved.hasSegment) {
        return saved.finish?.()
      }
    }
    if (recovered) {
      // Stopping only asks to keep the visible draft. An interrupted submit,
      // however, needs an explicit retry and must never send provisional text.
      if (saved.submitAfter || saved.finish) warn('听写草稿已保留，消息尚未发送。请核对后再发送。')
      else if (phase === 'error') warn('语音识别中断，已保留听写草稿。', true)
      return
    }
    if (saved.finish) return saved.finish()
    if (saved.submitAfter) submit(saved.alternate)
  }

  document.addEventListener('keydown', event => {
    if (!take || event.isComposing || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }, true)

  // T3 Code's auto mode treats a quick press as a toggle and a held
  // shortcut as push-to-talk. Bind keyup to the original recording.
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || !event.metaKey || !event.shiftKey ||
        event.ctrlKey || event.altKey || event.code !== 'KeyD' || !button.offsetWidth ||
        document.querySelector('dialog:modal, #modelMenu:not([hidden]), main[inert]')) return
    event.preventDefault()
    if (event.repeat || button.disabled) return
    if (take) return stop()
    button.click()
    if (take) held = { take, time: performance.now() }
  })

  function release(): void {
    const press = held
    held = null
    if (!press || take !== press.take || performance.now() - press.time < __WORK_COMPOSER__.holdThresholdMs) return
    if (take.phase === 'preparing') take.released = true
    else stop()
  }

  window.addEventListener('keyup', event => {
    if (event.code === 'KeyD' || !event.metaKey || !event.shiftKey) release()
  })
  window.addEventListener('blur', release)
  // Hiding the window stops capture for privacy. Only explicit cancellation
  // should undo a visible transcript. Never submit from the background.
  function hide(): void {
    const saved = take
    if (!saved) return
    send('cancel')
    if (!saved.partial && !saved.submitAfter && !saved.finish) return end()
    saved.completing = false
    void speechWindow().workSpeechEvent?.({ id: saved.id, phase: 'cancelled' })
  }
  window.addEventListener('pagehide', hide)
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide() })
  paint()
  return {
    displayText: text => editor === draft && take?.original === text && take.displayed === draft.value ? draft.value : text,
    start,
    cancel,
    stop,
    get phase() { return take?.phase },
    finish(callback) {
      if (!take || editor === draft) return false
      take.finish = callback
      if (take.phase === 'preparing') take.released = true
      else stop()
      return true
    },
  }
}
