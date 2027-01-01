import { onLocaleChange, t } from '../i18n.ts'

export type SpeakerPosition = 1 | 2 | 3
export type SpeakerProfileRequest =
  | { readonly op: 'inspect' | 'delete' }
  | { readonly op: 'record'; readonly position: SpeakerPosition; readonly sessionId: string }
  | { readonly op: 'cancel'; readonly sessionId: string }
export type SpeakerProfileFn = (request: SpeakerProfileRequest) => Promise<unknown>

interface Reply {
  status: 'ready' | 'next' | 'retake' | 'enrolled' | 'cancelled' | 'deleted' | 'error'
  enrolled: boolean
  available: boolean
  position?: SpeakerPosition
  positions?: SpeakerPosition[]
  code?: 'busy' | 'permission' | 'model' | 'storage' | 'capture' | 'invalid'
}

export interface SpeakerProfileHandle {
  load(): Promise<void>
  deactivate(): void
  isBusy(): boolean
}
interface SpeakerProfileTimers {
  setInterval(handler: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

const POSITIONS: readonly SpeakerPosition[] = [1, 2, 3]
const PROMPTS = [
  'companion.settings.voice.speaker.prompt1',
  'companion.settings.voice.speaker.prompt2',
  'companion.settings.voice.speaker.prompt3',
]
const CODE_KEYS: Record<NonNullable<Reply['code']>, string> = {
  busy: 'errBusy', permission: 'errPermission', model: 'errModel',
  storage: 'errStorage', capture: 'errCapture', invalid: 'errInvalid',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const key = (name: string): string => `companion.settings.voice.speaker.${name}`
const isPosition = (value: unknown): value is SpeakerPosition => value === 1 || value === 2 || value === 3
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parse(raw: unknown): Reply | null {
  if (!isRecord(raw) || typeof raw.status !== 'string' ||
      !['ready', 'next', 'retake', 'enrolled', 'cancelled', 'deleted', 'error'].includes(raw.status) ||
      typeof raw.enrolled !== 'boolean' || typeof raw.available !== 'boolean') return null
  if (raw.position !== undefined && !isPosition(raw.position)) return null
  if (raw.positions !== undefined && (!Array.isArray(raw.positions) || !raw.positions.every(isPosition))) return null
  const codes = ['busy', 'permission', 'model', 'storage', 'capture', 'invalid']
  return {
    status: raw.status as Reply['status'], enrolled: raw.enrolled, available: raw.available,
    ...(isPosition(raw.position) ? { position: raw.position } : {}),
    ...(Array.isArray(raw.positions) ? { positions: [...new Set(raw.positions as SpeakerPosition[])] } : {}),
    ...(typeof raw.code === 'string' && codes.includes(raw.code) ? { code: raw.code as Reply['code'] } : {}),
  }
}

function node(tag: string, className = '', text = ''): HTMLElement {
  const result = document.createElement(tag)
  if (className) result.className = className
  if (text) result.textContent = text
  return result
}

function button(label: string, className: string, disabled: boolean, click: () => void): HTMLButtonElement {
  const result = node('button', className, label) as HTMLButtonElement
  result.type = 'button'
  result.disabled = disabled
  result.addEventListener('click', click)
  return result
}

export function mountSpeakerProfileCard(
  host: HTMLElement,
  request: SpeakerProfileFn,
  options: {
    readonly beforeRecord?: () => void
    readonly active?: () => boolean
    readonly createSessionId?: () => string | null
    readonly timers?: SpeakerProfileTimers
  } = {},
): SpeakerProfileHandle {
  let enrolled = false
  let available = false
  let loaded = false
  let busy: 'inspect' | 'record' | 'cancel' | 'delete' | null = null
  let sessionId: string | null = null
  let position: SpeakerPosition | null = null
  let retakes: SpeakerPosition[] = []
  let completed: SpeakerPosition[] = []
  let confirmingDelete = false
  let note: string | null = null
  let noteParams: Readonly<Record<string, string | number>> | undefined
  let epoch = 0
  let timer: unknown = null
  let seconds = 5
  let countdownNode: HTMLElement | null = null

  const root = node('div', 'cp-stack cp-speaker-card')
  host.replaceChildren(root)
  const isActive = options.active ?? (() => !host.hidden)
  const timers = options.timers ?? {
    setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
    clearInterval: handle => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  }
  const clearTimer = (): void => { if (timer !== null) timers.clearInterval(timer); timer = null }
  const cancelRequest = (id: string): void => {
    try { void request({ op: 'cancel', sessionId: id }).catch(() => {}) } catch { /* best effort */ }
  }
  const invalidate = (): void => { epoch += 1; clearTimer() }

  function render(): void {
    countdownNode = null
    const header = node('div', 'cp-head cp-speaker-head')
    const title = node('div', 'cp-copy')
    title.append(node('strong', '', t(key('title'))), node('span', '', t(key('subtitle'))))
    const badge = node('span', `cf-pill ${!loaded || !available ? 'is-warn' : enrolled ? 'is-ok' : 'is-warn'}`,
      !loaded ? t(key('badgeUnknown')) : !available && enrolled ? t(key('badgeEnrolledNoModel')) : enrolled ? t(key('badgeEnrolled')) : t(key('badgeOff')))
    header.append(title, badge)
    root.replaceChildren(header, node('small', 'cp-speaker-disclaimer', t(key('disclaimer'))))

    const list = node('ol', 'cp-speaker-prompts')
    POSITIONS.forEach((p, i) => {
      const state = retakes.includes(p) ? 'retake' : position === p ? 'current' : completed.includes(p) ? 'done' : 'pending'
      const row = node('li', `cp-speaker-prompt is-${state}`)
      row.dataset.speakerPosition = String(p)
      row.append(node('span', 'cp-speaker-index', String(p)), node('span', 'cp-speaker-text', t(PROMPTS[i]!)))
      const tag = state === 'retake' ? 'tagRetake' : state === 'current'
        ? busy === 'record' ? 'tagRecording' : 'tagNext'
        : state === 'done' ? 'tagDone' : 'tagPending'
      row.append(node('span', `cf-pill cp-speaker-tag${state === 'done' ? ' is-ok' : state === 'retake' ? ' is-warn' : ''}`, t(key(tag))))
      list.append(row)
    })
    root.append(list)
    if (enrolled && sessionId) root.append(node('p', 'cp-note cp-speaker-keep', t(key('keepOldHint'))))
    if (busy === 'record') {
      countdownNode = node('p', 'cp-note cp-speaker-countdown')
      countdownNode.textContent = seconds
        ? t(key('countdown'), { position: position ?? 1, seconds })
        : t(key('countdownElapsed'), { position: position ?? 1 })
      root.append(countdownNode)
    }
    if (note) {
      const isError = note.startsWith('!')
      const message = isError ? note.slice(1) : note
      const status = node('p', isError ? 'cp-error' : 'cp-note', t(message, noteParams))
      status.setAttribute('role', isError ? 'alert' : 'status')
      root.append(status)
    }
    const actions = node('div', 'cp-actions cp-speaker-actions')
    const canRecord = loaded && available && busy === null && !confirmingDelete
    const next = position ?? 1
    actions.append(button(
      busy === 'record' ? t(key('btnRecording')) : position ? t(key(retakes.includes(next) ? 'btnRetake' : 'btnRecordNext'), { position: next }) : t(key(enrolled ? 'btnReenroll' : 'btnStart')),
      'cf-btn is-primary is-sm', !canRecord, record,
    ))
    if (sessionId && (busy === 'record' || busy === 'cancel' || busy === null)) {
      actions.append(button(t(key(busy === 'cancel' ? 'btnCancelling' : 'btnCancel')), 'cf-btn is-ghost is-sm', busy === 'cancel', cancel))
    }
    if (enrolled && !confirmingDelete) actions.append(button(t(key('btnDelete')), 'cf-btn is-ghost is-sm cp-speaker-danger', busy !== null, () => {
      confirmingDelete = true; note = null; render()
    }))
    root.append(actions)
    if (confirmingDelete) {
      const confirm = node('div', 'cp-warn cp-speaker-confirm')
      confirm.append(node('span', '', t(key('deleteConfirmHint'))))
      confirm.append(button(t(key('btnDeleteConfirm')), 'cf-btn is-sm cp-speaker-danger-solid', busy !== null, remove))
      confirm.append(button(t(key('btnDeleteCancel')), 'cf-btn is-ghost is-sm', false, () => { confirmingDelete = false; render() }))
      root.append(confirm)
    }
  }

  async function load(): Promise<void> {
    if (busy) return
    const token = ++epoch
    loaded = false; enrolled = false; available = false
    busy = 'inspect'; note = null; noteParams = undefined; render()
    try {
      const res = parse(await request({ op: 'inspect' }))
      if (token !== epoch) return
      busy = null
      if (res?.status === 'ready') {
        loaded = true; enrolled = res.enrolled; available = res.available
        note = !available ? key('modelMissing') : null
      } else note = `!${key(res?.code ? CODE_KEYS[res.code] : 'errInvalid')}`
      render()
    } catch {
      if (token !== epoch) return
      busy = null; note = `!${key('errInvalid')}`; render()
    }
  }

  async function record(): Promise<void> {
    if (!isActive() || busy || !loaded || !available) return
    const fresh = sessionId === null
    if (fresh) {
      const id = options.createSessionId?.() ?? globalThis.crypto?.randomUUID?.()
      if (!id || !UUID.test(id)) { note = `!${key('errInvalid')}`; render(); return }
      sessionId = id
      position = 1
      retakes = []
      completed = []
    }
    const id = sessionId!
    const current = position ?? 1
    const token = ++epoch
    busy = 'record'; seconds = 5; note = null; noteParams = undefined
    options.beforeRecord?.(); render()
    timer = timers.setInterval(() => {
      seconds = Math.max(0, seconds - 1)
      if (countdownNode) countdownNode.textContent = seconds
        ? t(key('countdown'), { position: current, seconds })
        : t(key('countdownElapsed'), { position: current })
      if (!seconds) clearTimer()
    }, 1000)
    try {
      const res = parse(await request({ op: 'record', position: current, sessionId: id }))
      if (token !== epoch) return
      clearTimer(); busy = null
      if (!res || !['next', 'retake', 'enrolled'].includes(res.status) || (res.status === 'enrolled' && !res.enrolled)) {
        cancelRequest(id); sessionId = null; position = null; retakes = []; completed = []
        note = `!${key(res?.status === 'error' && res.code ? CODE_KEYS[res.code] : 'errInvalid')}`
      }
      else if (res.status === 'next') {
        enrolled = res.enrolled; available = res.available; completed = [...new Set([...completed, current])]
        position = res.position ?? POSITIONS.find(p => !completed.includes(p)) ?? null
        retakes = retakes.filter(p => p !== current)
        note = key('nextReady'); noteParams = { recorded: current, next: position ?? current }
      } else if (res.status === 'retake') {
        enrolled = res.enrolled; available = res.available
        retakes = res.positions ?? (res.position ? [res.position] : [current])
        position = res.position ?? retakes[0] ?? current
        note = key(retakes.length === 1 ? 'retakeSingle' : 'retakeMultiple')
        noteParams = retakes.length === 1 ? { position: position ?? current } : { positions: retakes.join(' / '), next: position ?? current }
      } else if (res.status === 'enrolled' && res.enrolled) {
        enrolled = true; available = res.available; sessionId = null; position = null; retakes = []; completed = [...POSITIONS]
        note = key('enrolledDone')
      } else {
        enrolled = res.enrolled; available = res.available; sessionId = null; position = null; note = `!${key(res.code ? CODE_KEYS[res.code] : 'errInvalid')}`
      }
      render()
    } catch {
      if (token === epoch) {
        clearTimer(); cancelRequest(id); busy = null; sessionId = null; position = null; retakes = []; completed = []
        note = `!${key('errCapture')}`; render()
      }
    }
  }

  async function cancel(): Promise<void> {
    if (!sessionId || busy === 'cancel' || busy === 'delete') return
    const id = sessionId
    const token = ++epoch
    clearTimer(); busy = 'cancel'; render()
    try {
      const res = parse(await request({ op: 'cancel', sessionId: id }))
      if (token !== epoch) return
      busy = null; sessionId = null; position = null; retakes = []; completed = []
      if (res?.status === 'cancelled') {
        enrolled = res.enrolled; available = res.available
        note = key(enrolled ? 'cancelledKeptOld' : 'cancelled')
      } else note = `!${key(res?.code ? CODE_KEYS[res.code] : 'errInvalid')}`
      render()
    } catch {
      if (token === epoch) { busy = null; sessionId = null; position = null; note = `!${key('errInvalid')}`; render() }
    }
  }

  async function remove(): Promise<void> {
    if (!confirmingDelete || busy) return
    const token = ++epoch
    busy = 'delete'; confirmingDelete = false; render()
    try {
      const res = parse(await request({ op: 'delete' }))
      if (token !== epoch) return
      busy = null
      if (res?.status === 'deleted' && !res.enrolled) {
        enrolled = false; available = res.available; sessionId = null; position = null; completed = []; retakes = []; note = key('deletedDone')
      } else note = `!${key(res?.code ? CODE_KEYS[res.code] : 'errInvalid')}`
      render()
    } catch {
      if (token === epoch) { busy = null; note = `!${key('errInvalid')}`; render() }
    }
  }

  function deactivate(): void {
    const id = sessionId
    invalidate()
    busy = null; sessionId = null; position = null; retakes = []; completed = []; confirmingDelete = false
    if (id) cancelRequest(id)
    render()
  }

  const onLocale = (): void => render()
  onLocaleChange(onLocale)
  render()
  return { load, deactivate, isBusy: () => busy === 'record' || busy === 'cancel' || busy === 'delete' }
}
