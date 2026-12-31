import { voiceBars } from './algorithms/voice-level.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'

declare const __WORK_COMPOSER__: {
  readonly holdThresholdMs: number
}

export type DictationPhase = 'preparing' | 'recording' | 'transcribing'
export type DictationNotice = (text: string, error?: boolean) => void

export interface DictationPort {
  postMessage(message: { readonly action: 'start' | 'stop' | 'cancel'; readonly id: string }): Promise<unknown>
}

export interface SpeechEventPayload {
  readonly id: string
  readonly phase: 'level' | 'error' | 'cancelled' | 'partial' | 'recording' | 'transcribing' | 'final'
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
}

export interface DictationOptions {
  readonly editor: HTMLTextAreaElement
  readonly button: HTMLButtonElement
  readonly refresh: () => void
  readonly notice: DictationNotice
  readonly submit: (alternate?: boolean) => void
  readonly workspace: DictationWorkspace
  readonly draftEditor: () => DictationDraftEditor
}

export interface DictationController {
  start?(target?: HTMLTextAreaElement, trigger?: HTMLButtonElement, status?: DictationNotice): void
  cancel?(): void
  stop?(submitAfter?: boolean, alternate?: boolean): void
  readonly phase?: DictationPhase
  finish?(callback: () => void): boolean
}

interface DictationTake {
  readonly id: string
  phase: DictationPhase
  readonly start: number
  readonly end: number
  readonly original: string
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

// The recognizer never owns a draft. Bind its final result to the original
// selection and discard late events after navigation or cancellation.
export function createDictation(
  port: DictationPort | undefined,
  { editor: draft, button: mic, refresh, notice: inform, submit, workspace, draftEditor }: DictationOptions,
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
    recording: '停止并转写（Esc 取消）',
    transcribing: '正在转写…',
    idle: '语音输入（' + shortcutLabel('⌘⇧D') + '，按住说话或轻按切换）',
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
    if (!take) notice('')
    else notice(phase === 'recording' ? '正在听写 · Esc 取消' : labels[phase])
  }

  function end(message = ''): void {
    take = null
    paint()
    if (message) notice(message, true)
    editor = draft
    button = mic
    notice = inform
    refresh()
  }

  function send(action: 'start' | 'stop' | 'cancel'): void {
    if (!take) return
    const id = take.id
    activePort.postMessage({ action, id }).catch(error => {
      if (id === take?.id) end(errorMessage(error, '无法启动语音输入。'))
    })
  }

  function cancel(): void {
    if (!take) return
    send('cancel')
    end()
  }

  function stop(submitAfter = false, alternate = false): void {
    if (take?.phase !== 'recording') return
    take.phase = 'transcribing'
    take.submitAfter = submitAfter
    take.alternate = alternate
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
    const selection = editor === draft ? draftEditor().selection() : { start: editor.selectionStart, end: editor.selectionEnd }
    if (editor === draft) draftEditor().focus()
    else editor.focus({ preventScroll: true })
    take = { id: crypto.randomUUID(), phase: 'preparing', ...selection, original: editor.value }
    paint()
    refresh()
    send('start')
  }

  mic.onclick = () => start()
  speechWindow().workSpeechEvent = async ({ id, phase, text, level }) => {
    if (!take || take.id !== id) return
    if (phase === 'level') {
      if (take.phase === 'recording' && editor === draft) draw(level)
      return
    }
    if (phase === 'error') return end(text || '语音识别失败。')
    if (phase === 'cancelled') return end()
    if (phase === 'partial') {
      if (take.phase === 'recording') notice((text ?? '') + ' · Esc 取消')
      return
    }
    if (phase === 'recording' || phase === 'transcribing') {
      take.phase = phase
      if (phase === 'recording' && take.released) return stop()
      paint()
      refresh()
      return
    }
    if (phase !== 'final') return
    const saved = take
    const target = editor
    const warn = notice
    let finalText = text
    const fits = (value: string): boolean => target.maxLength < 0 ||
      value.length + saved.original.length - (saved.end - saved.start) <= target.maxLength
    const { state, thread } = workspace.view()
    if (state.textGeneration?.cleanup && thread && finalText?.trim()) {
      notice('正在整理转写文本…')
      try {
        const result = await workspace.providers({
          action: 'textGenerators',
          op: 'speech',
          threadId: thread.id,
          provider: thread.provider,
          projectId: thread.projectId,
          text: finalText,
        })
        if (result.text && fits(result.text)) {
          finalText = result.text
        }
      } catch { /* Preserve the original transcript on failure. */ }
      if (take !== saved || workspace.view().thread?.id !== thread.id) return
    }
    end()
    if (target.value !== saved.original) return
    if (!finalText?.trim()) return saved.finish?.()
    if (!fits(finalText)) {
      return warn('转写结果超出长度上限，请缩短内容。' + finalText, true)
    }
    if (target === draft) {
      if (!draftEditor().replace(finalText, saved.start, saved.end)) return
    } else {
      target.setRangeText(finalText, saved.start, saved.end, 'end')
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.focus({ preventScroll: true })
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
  window.addEventListener('pagehide', cancel)
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancel() })
  paint()
  return {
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
