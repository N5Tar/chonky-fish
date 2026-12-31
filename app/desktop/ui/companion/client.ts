import { syncLocale, t } from '../i18n.ts'
import { validateOwnerAvatarDataUrl } from '../../algorithms/owner-avatar.ts'
import { mountMessage } from '../conversation/markdown.tsx'
import { createStandardMessageRow, applyMessageAvatar } from '../conversation/row.ts'
import { resolveConversationSpeakers, type ConversationSpeaker } from '../conversation/algorithms/avatar-layout.ts'
import {
  createScrollController,
  defaultShouldUpdateRow,
  reconcileRows,
  syncContainerAvatarLayout,
  trackTimelineSelection,
  type ReconcileRowEntry,
} from '../conversation/timeline.ts'
import {
  bindComposerInteractions,
  createComposerElement,
  observeTextareaWidth,
  shouldClearDraftAfterSend,
  type ComposerElementHandle,
} from '../conversation/composer.ts'
import {
  acceptPendingTurn,
  buildCompanionDisplayMessages,
  createPendingTurn,
  reconcilePendingTurns,
  type CompanionDisplayMessage,
  type CompanionHostDisplayMessage,
  type HostSnapshotStatus,
  type HostVisibleMessage,
  type PendingTurn,
  type PendingTurnPhase,
} from './algorithms/pending-turn.ts'
import {
  createCompanionChat,
  type CompanionChatBridge,
  type CompanionChatRoutes,
  type CompanionFetcher,
  type EventSourceConstructor,
  type VoiceControllerLike,
} from './chat-bridge.ts'
import { createModelSelector, type ModelSelectorController } from './model-selector.ts'

declare const __COMPANION_ICONS__: string | undefined

interface CompanionVoiceBundle {
  createDesktopVoiceController?(options: { readonly chat: CompanionChatBridge }): VoiceControllerLike
  createVoiceComposerControl?(options: {
    readonly button: HTMLButtonElement
    readonly chat: CompanionChatBridge
    readonly toast: (message: string) => void
  }): { dispose(): void }
}

interface CompanionStateBridge {
  readonly endpoint?: string
  readonly sessionEndpoint?: string
}

export interface CompanionPageConfig {
  readonly resolvedLocale?: string | null
  readonly locale?: string | null
  readonly sessionId?: string
  readonly reportSession?: boolean
  readonly modelsEnabled?: boolean
  readonly voiceEnabled?: boolean
  readonly assets?: { readonly avatar?: string; readonly ownerAvatar?: string | null }
  readonly routes?: CompanionChatRoutes & { readonly preferences?: string }
  readonly limits?: { readonly maxDraftChars?: number }
}

export interface MountCompanionPageOptions {
  readonly fetcher?: CompanionFetcher
  readonly EventSourceCtor?: EventSourceConstructor
  readonly voiceBundle?: CompanionVoiceBundle | null
}

export interface CompanionPageHandle {
  readonly chat: CompanionChatBridge
  readonly composer: ComposerElementHandle
  readonly modelSelector: ModelSelectorController | null
  hydrateState(): Promise<boolean>
  feedFish(): Promise<void>
  dispose(): void
}

declare global {
  var __CHONKYFISH_COMPANION__: CompanionPageConfig | undefined
  var __CHONKYFISH_STATE__: CompanionStateBridge | undefined
  var ChonkyFishVoiceBundle: CompanionVoiceBundle | undefined
  interface Window {
    __CHONKYFISH_COMPANION__?: CompanionPageConfig
    __CHONKYFISH_STATE__?: CompanionStateBridge
    ChonkyFishVoiceBundle?: CompanionVoiceBundle
    __chonkyfishCompanionPage?: CompanionPageHandle
  }
}

interface PetState {
  name?: string
  balance?: number
  ledger?: unknown[]
  [key: string]: unknown
}

interface LastClearedSend {
  readonly messageId: string
  readonly text: string
  readonly sessionId: string
  readonly epoch: string
  readonly inputRevision: number
}

type CompanionDisplayRow = CompanionDisplayMessage<CompanionHostDisplayMessage>
type CompanionRowEntry = ReconcileRowEntry<CompanionDisplayRow, ConversationSpeaker>

const SPRITE_ID = 'cf-companion-file-icons'
const ICON_SPRITE_TEXT = typeof __COMPANION_ICONS__ === 'string' ? __COMPANION_ICONS__ : ''

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPendingItem = (item: CompanionDisplayRow | undefined): boolean =>
  Boolean(item && item.role === 'user' && 'pending' in item && item.pending)

function isButtonElement(el: HTMLElement | null): el is HTMLButtonElement {
  return el !== null && el.tagName === 'BUTTON'
}

function isSelectElement(el: HTMLElement | null): el is HTMLSelectElement {
  return el !== null && el.tagName === 'SELECT'
}

function injectIconSprite(): void {
  if (typeof document === 'undefined' || !ICON_SPRITE_TEXT || typeof DOMParser !== 'function') return
  if (document.getElementById(SPRITE_ID) || !document.body) return
  const parsed = new DOMParser().parseFromString(`<div xmlns="http://www.w3.org/1999/xhtml">${ICON_SPRITE_TEXT}</div>`, 'application/xml')
  if (parsed.querySelector('parsererror')) return
  const host = document.createElement('div')
  host.id = SPRITE_ID
  host.className = 'file-icon-sprite'
  host.setAttribute('aria-hidden', 'true')
  for (const child of Array.from(parsed.documentElement.childNodes)) {
    host.appendChild(document.importNode(child, true))
  }
  document.body.appendChild(host)
}

function createVoiceButton(disabled: boolean): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.id = 'voice-button'
  btn.className = 'cf-companion-voice'
  btn.type = 'button'
  btn.disabled = Boolean(disabled)
  btn.setAttribute('aria-label', t('companion.voice.start'))
  btn.setAttribute('title', t('companion.voice.start'))
  btn.setAttribute('aria-pressed', 'false')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const ns = svg.namespaceURI ?? 'http://www.w3.org/2000/svg'
  svg.setAttribute('class', 'icon')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '9')
  rect.setAttribute('y', '2')
  rect.setAttribute('width', '6')
  rect.setAttribute('height', '12')
  rect.setAttribute('rx', '3')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8')
  svg.append(rect, path)
  btn.appendChild(svg)
  return btn
}

function createModelSelectElement(): HTMLSelectElement {
  const select = document.createElement('select')
  select.id = 'desktop-model-select'
  select.className = 'desktop-model-select'
  select.setAttribute('aria-label', t('companion.model.selectLabel'))
  const option = document.createElement('option')
  option.value = ''
  option.textContent = t('companion.model.loading')
  select.appendChild(option)
  return select
}

function defaultPetState(): PetState {
  return { name: t('companion.defaultName'), balance: 128, ledger: [] }
}

function createSendRejectError(message: string, code: string): Error & { code: string; outcome: 'not_applied' } {
  return Object.assign(new Error(message), { code, outcome: 'not_applied' as const })
}

export function mountCompanionPage(
  config: CompanionPageConfig = globalThis.__CHONKYFISH_COMPANION__ || {},
  {
    fetcher = (url, init) => globalThis.fetch(url, init),
    EventSourceCtor = globalThis.EventSource,
    voiceBundle = globalThis.ChonkyFishVoiceBundle,
  }: MountCompanionPageOptions = {},
): CompanionPageHandle {
  injectIconSprite()
  syncLocale(config)

  const get = (id: string): HTMLElement | null => document.getElementById(id)
  const avatarSrc = typeof config.assets?.avatar === 'string' ? config.assets.avatar : ''
  const hasInitialOwnerAvatar = Boolean(config.assets && Object.hasOwn(config.assets, 'ownerAvatar'))
  let ownerAvatarSrc = validateOwnerAvatarDataUrl(config.assets?.ownerAvatar) ?? ''
  let ownerAvatarEtag = ''
  let ownerAvatarSeq = 0
  let ownerAvatarInFlightSeq = 0
  const routes = config.routes || {}
  const stateBridge = globalThis.__CHONKYFISH_STATE__ || null

  const feed = get('feed')
  const messagesEl = get('messages')
  const emptyEl = get('cf-conv-empty')
  const emptyTitleEl = get('cf-companion-empty-title')
  const composerMount = get('cf-companion-composer-mount')
  const latestButton = get('latest')
  const footEl = get('chat-foot')
  const topBalanceEl = get('top-balance')
  const feedButtonEl = get('feed-button')
  const feedButton = isButtonElement(feedButtonEl) ? feedButtonEl : null
  const restartButton = get('restart-button')
  const toastEl = get('toast')
  const confirmEl = get('dfy-confirm')
  const confirmTextEl = get('dfy-confirm-text')
  const confirmOkEl = get('dfy-confirm-ok')
  const confirmCancelEl = get('dfy-confirm-cancel')

  let petName = t('companion.defaultName')
  let petState: PetState = defaultPetState()
  let panelGeneration = 0
  let stateLoaded = false
  let feeding = false
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let confirmResolve: ((value: boolean) => void) | null = null
  let sending = false
  let inputRevision = 0
  let lastClearedSend: LastClearedSend | null = null
  const recentErrors = new Map<string, string>()
  let lastSessionKey = ''
  let voiceCallState = 'idle'
  let disposed = false
  let jumpHighlightTimer: ReturnType<typeof setTimeout> | undefined
  let jumpCheckHandled = false
  let pendingSeq = 0
  let pendingTurns: PendingTurn[] = []
  const entries = new Map<string, CompanionRowEntry>()
  const userAvatarSpeakers = new WeakMap<CompanionRowEntry, { current: ConversationSpeaker | null }>()

  const getOwnerAvatarSrc = (): string => ownerAvatarSrc

  function refreshOwnerAvatars(): void {
    for (const entry of entries.values()) {
      const speakerRef = userAvatarSpeakers.get(entry)
      if (speakerRef && entry.updateAvatar) {
        entry.updateAvatar(speakerRef.current)
      }
    }
  }

  function resolveOwnerAvatarValue(value: unknown): string | null {
    if (value === null || value === '') return ''
    return validateOwnerAvatarDataUrl(value)
  }

  function setOwnerAvatarSrc(next: string): void {
    if (next === ownerAvatarSrc) return
    ownerAvatarSrc = next
    refreshOwnerAvatars()
  }

  async function hydrateOwnerAvatar(force = false): Promise<void> {
    const endpoint = routes.preferences
    if (disposed || !endpoint || typeof fetcher !== 'function') return
    if (!force && ownerAvatarInFlightSeq !== 0 && ownerAvatarInFlightSeq === ownerAvatarSeq) return
    const seq = ++ownerAvatarSeq
    ownerAvatarInFlightSeq = seq
    try {
      const response = await fetcher(endpoint, {
        cache: 'no-store',
        ...(ownerAvatarEtag ? { headers: { 'if-none-match': ownerAvatarEtag } } : {}),
      })
      if (disposed || seq !== ownerAvatarSeq) return
      if (response.status === 304 || !response.ok) return
      const payload = await response.json().catch(() => null)
      if (disposed || seq !== ownerAvatarSeq || !isRecord(payload)) return
      const prefs = isRecord(payload.preferences) ? payload.preferences : null
      if (!prefs || !Object.hasOwn(prefs, 'ownerAvatar')) return
      ownerAvatarEtag = response.headers?.get?.('etag') || ''
      setOwnerAvatarSrc(resolveOwnerAvatarValue(prefs.ownerAvatar) ?? '')
    } catch {
      /* keep current avatar on transient error */
    } finally {
      if (ownerAvatarInFlightSeq === seq) ownerAvatarInFlightSeq = 0
    }
  }

  const renderAssistantAvatar = (): HTMLImageElement => {
    const img = document.createElement('img')
    img.src = avatarSrc
    img.alt = ''
    img.setAttribute('aria-hidden', 'true')
    img.draggable = false
    return img
  }

  const waitingPhaseLabel = (phase: PendingTurnPhase): string => (
    phase === 'running'
      ? t('companion.presence.thinking')
      : phase === 'accepted'
        ? t('companion.chat.waitingReply')
        : t('composer.sending')
  )

  function removePendingTurn(localId: string): boolean {
    const next = pendingTurns.filter(turn => turn.localId !== localId)
    if (next.length === pendingTurns.length) return false
    pendingTurns = next
    return true
  }

  function syncUserRowPending(row: HTMLElement, item: CompanionDisplayRow): void {
    const isPending = isPendingItem(item)
    row.classList?.toggle('is-pending', isPending)
    if (row.dataset) {
      row.dataset.messageId = item.id
      if (isPending) row.dataset.pending = 'true'
      else delete row.dataset.pending
    }
    if (isPending) row.setAttribute?.('aria-busy', 'true')
    else row.removeAttribute?.('aria-busy')
  }

  function createWaitingRow(speaker: ConversationSpeaker | null): CompanionRowEntry {
    const row = document.createElement('div')
    row.className = 'message cf-companion-waiting'
    row.setAttribute('role', 'status')
    const avatarSlot = document.createElement('span')
    const main = document.createElement('div')
    main.className = 'msg-main'
    const line = document.createElement('div')
    line.className = 'cf-companion-waiting-line'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'cf-companion-waiting-icon')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS(svg.namespaceURI ?? 'http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', 'M21 12a9 9 0 1 1-9-9')
    svg.append(path)
    const label = document.createElement('span')
    label.className = 'cf-companion-waiting-text'
    line.append(svg, label)
    main.append(line)
    row.append(avatarSlot, main)
    applyMessageAvatar(row, avatarSlot, speaker, { renderAssistantAvatar })
    return {
      row,
      hasAvatar: true,
      updateAvatar: next => applyMessageAvatar(row, avatarSlot, next, { renderAssistantAvatar }),
      update(next: CompanionDisplayRow) {
        row.dataset.phase = (next.role === 'waiting' ? next.status : '') || 'sending'
        label.textContent = next.text
      },
    }
  }

  const currentSessionKey = (): string => `${chat.getSessionId()}\0${String(chat.getEpoch())}`

  function clearPendingDraftRecovery(): void {
    lastClearedSend = null
    recentErrors.clear()
  }

  function recordStatusError(status: HostSnapshotStatus): void {
    const err = status?.error
    const msgId = typeof err?.messageId === 'string' && err.messageId ? err.messageId : ''
    if (!msgId) return
    const sid = chat.getSessionId()
    const ep = String(chat.getEpoch())
    if (!sid || ep === '') return
    const key = `${sid}\0${ep}\0${msgId}`
    const message = typeof err?.message === 'string' && err.message.trim()
      ? err.message
      : (typeof err?.code === 'string' && err.code ? err.code : t('companion.chat.sendFailed'))
    recentErrors.set(key, message)
    if (recentErrors.size > 16) {
      const oldest = recentErrors.keys().next().value
      if (oldest !== undefined) recentErrors.delete(oldest)
    }
  }

  function toast(message: string): void {
    if (disposed || !toastEl || !message) return
    toastEl.textContent = String(message)
    toastEl.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600)
  }

  function updatePetNameUI(): void {
    if (emptyTitleEl) emptyTitleEl.textContent = t('companion.chat.emptyTitle', { name: petName })
  }

  function updateBalanceUI(): void {
    const raw = Number(petState?.balance)
    const balance = Number.isFinite(raw) ? raw : 128
    if (topBalanceEl) topBalanceEl.textContent = balance.toLocaleString('zh-CN')
  }

  function syncFeedButton(): void {
    if (feedButton) feedButton.disabled = Boolean(!stateBridge?.endpoint || feeding)
  }

  // Matches app/desktop/modules/panel-state.ts: GET returns { generation, state } or {}.
  async function hydrateState(): Promise<boolean> {
    if (disposed || !stateBridge?.endpoint || typeof fetcher !== 'function') return false
    try {
      const response = await fetcher(stateBridge.endpoint, { cache: 'no-store' })
      if (disposed || !response.ok) return false
      const payload = await response.json().catch(() => null)
      if (disposed || !isRecord(payload)) return false
      if (isRecord(payload.state)) {
        panelGeneration = Number.isSafeInteger(payload.generation) && Number(payload.generation) >= 0 ? Number(payload.generation) : 0
        petState = { ...defaultPetState(), ...payload.state }
      } else {
        panelGeneration = 0
        petState = defaultPetState()
      }
      if (typeof petState.name === 'string' && petState.name.trim()) petName = petState.name.trim()
      stateLoaded = true
      updatePetNameUI()
      updateBalanceUI()
      return true
    } catch {
      return false
    }
  }

  // Matches panel-state.js PUT { version: 1, generation, savedAt, state } -> 204 increments generation.
  async function feedFish(): Promise<void> {
    if (disposed) return
    if (!stateBridge?.endpoint || feeding) {
      if (!stateBridge?.endpoint) toast(t('companion.pet.stateUnavailable'))
      return
    }
    feeding = true
    syncFeedButton()
    try {
      if (!stateLoaded) {
        const loaded = await hydrateState()
        if (disposed) return
        if (!loaded) {
          toast(t('companion.pet.stateUnavailable'))
          return
        }
      }
      const raw = Number(petState.balance)
      const balance = Number.isFinite(raw) ? raw : 128
      if (balance < 12) {
        toast(t('companion.pet.lowBalance'))
        return
      }
      const nextState: PetState = {
        ...petState,
        balance: balance - 12,
        ledger: [
          {
            title: t('companion.pet.riceItem'),
            amount: -12,
            date: new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
            id: Date.now(),
          },
          ...(Array.isArray(petState.ledger) ? petState.ledger : []),
        ].slice(0, 40),
      }
      const response = await fetcher(stateBridge.endpoint, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          generation: panelGeneration,
          savedAt: new Date().toISOString(),
          state: nextState,
        }),
      })
      if (disposed) return
      if (response.status === 204) {
        panelGeneration += 1
        petState = nextState
        updateBalanceUI()
        toast(t('companion.pet.feedDone'))
        return
      }
      if (response.status === 409) {
        await hydrateState()
        if (disposed) return
        toast(t('companion.pet.feedConflict'))
        return
      }
      const rawPayload = await response.json().catch(() => null)
      if (disposed) return
      const payload = isRecord(rawPayload) ? rawPayload : null
      const rawError = payload?.error
      const errCode = isRecord(rawError) && typeof rawError.code === 'string'
        ? rawError.code
        : typeof rawError === 'string'
          ? rawError
          : t('companion.pet.feedFailed')
      throw new Error(errCode)
    } catch (error: unknown) {
      if (disposed) return
      toast(error instanceof Error && error.message ? error.message : t('companion.pet.feedFailed'))
    } finally {
      feeding = false
      if (!disposed) syncFeedButton()
    }
  }

  function ask(message: string): Promise<boolean> {
    if (!confirmEl || !confirmTextEl || !confirmOkEl || !confirmCancelEl) {
      return Promise.resolve(false)
    }
    if (confirmResolve) confirmResolve(false)
    confirmTextEl.textContent = message
    confirmEl.hidden = false
    confirmOkEl.focus?.()
    return new Promise(resolve => {
      confirmResolve = (value: boolean) => {
        confirmResolve = null
        confirmEl.hidden = true
        resolve(Boolean(value))
      }
    })
  }

  const onConfirmOk = () => confirmResolve?.(true)
  const onConfirmCancel = () => confirmResolve?.(false)
  const onConfirmKey = (event: KeyboardEvent) => {
    if (!confirmResolve) return
    if (event.key === 'Escape') {
      event.preventDefault()
      confirmResolve(false)
    }
  }
  confirmOkEl?.addEventListener('click', onConfirmOk)
  confirmCancelEl?.addEventListener('click', onConfirmCancel)
  document.addEventListener('keydown', onConfirmKey)

  updatePetNameUI()
  updateBalanceUI()
  syncFeedButton()

  const chat = createCompanionChat({
    routes,
    initialSessionId: config.sessionId || 'desktop',
    reportSession: Boolean(config.reportSession),
    sessionEndpoint: stateBridge?.sessionEndpoint || routes.session || null,
    fetcher,
    EventSourceCtor,
  })

  // Only show status line on demand: connecting, error, or active voice call.
  function renderStatus(): void {
    if (!footEl) return
    const status = chat.getStatus()
    footEl.classList.remove('is-error', 'is-call')
    if (status.phase === 'connecting') {
      footEl.hidden = false
      footEl.textContent = t('companion.foot.connecting')
      return
    }
    if (status.phase !== 'ready') {
      footEl.hidden = false
      footEl.classList.add('is-error')
      const reason = status.error?.message || status.error?.code || t('companion.chat.unknownError')
      footEl.textContent = t('companion.foot.error', { reason })
      return
    }
    if (modelSelector?.getExecutor?.() === 'codex' && !modelSelector.isExecutorAvailable()) {
      footEl.hidden = false
      footEl.classList.add('is-error')
      footEl.textContent = t('companion.model.codexUnavailable')
      return
    }
    if (voiceCallState === 'preparing' || voiceCallState === 'connected' || voiceCallState === 'ending') {
      footEl.hidden = false
      footEl.classList.add('is-call')
      footEl.textContent = voiceCallState === 'connected'
        ? t('companion.voice.connected')
        : voiceCallState === 'ending'
          ? t('companion.voice.ending')
          : t('companion.voice.connecting')
      return
    }
    footEl.hidden = true
    footEl.textContent = ''
  }

  let modelSelector: ModelSelectorController | null = null
  const existingModelSelectEl = config.modelsEnabled ? get('desktop-model-select') : null
  const existingModelSelect = isSelectElement(existingModelSelectEl) ? existingModelSelectEl : null
  const modelSelect = config.modelsEnabled ? (existingModelSelect || createModelSelectElement()) : null
  const effortSelect = document.createElement('select')
  effortSelect.setAttribute('aria-label', t('models.effort'))
  effortSelect.hidden = true
  const voiceButton = config.voiceEnabled ? createVoiceButton(true) : null

  const composer = createComposerElement({
    inputId: 'chat-input',
    placeholder: t('companion.chat.placeholder'),
    ariaLabel: t('companion.chat.inputLabel'),
    maxLength: config.limits?.maxDraftChars || 32768,
    sendLabel: t('composer.send'),
    stopLabel: t('composer.stop'),
    toolsStart: modelSelect ? [...(!existingModelSelect ? [modelSelect] : []), effortSelect] : [],
    toolsEnd: voiceButton ? [voiceButton] : [],
  })
  if (composerMount) composerMount.replaceChildren(composer.root)

  modelSelector = config.modelsEnabled
    ? createModelSelector({
      select: modelSelect,
      effortSelect,
      routes,
      getExecutors: () => chat.getExecutors(),
      onChange() {
        renderStatus()
        syncButtons()
      },
      onSwitchingChange() {
        syncButtons()
      },
      onError: message => toast(message),
      t,
      fetcher,
    })
    : null

  // Route voice and typed sends through the same chat.send path without clearing the textarea draft.
  const baseSend = chat.send
  chat.send = (text, options) => {
    if (modelSelector?.isSwitching?.()) {
      return Promise.reject(createSendRejectError(t('companion.model.switching'), 'MODEL_SWITCHING'))
    }
    const executor = options && 'executor' in options && options.executor !== undefined
      ? options.executor
      : (modelSelector?.getExecutor?.() || 'pi')
    if (executor === 'codex' && !modelSelector?.isExecutorAvailable()) {
      return Promise.reject(createSendRejectError(t('companion.model.codexUnavailable'), 'CODEX_UNAVAILABLE'))
    }
    if (modelSelector && !modelSelector.isExecutorAvailable()) {
      return Promise.reject(createSendRejectError(t('models.choose'), 'MODEL_UNAVAILABLE'))
    }
    return baseSend(text, {
      executor,
      selection: modelSelector?.getSelection(),
      ...(options?.clientMessageId && { clientMessageId: options.clientMessageId }),
    })
  }

  let voiceController: VoiceControllerLike | null = null
  let voiceControl: { dispose(): void } | null = null
  let offVoiceState: (() => void) | null = null
  if (
    config.voiceEnabled &&
    voiceButton &&
    typeof voiceBundle?.createDesktopVoiceController === 'function' &&
    typeof voiceBundle?.createVoiceComposerControl === 'function'
  ) {
    // Omit partial routes so createDesktopVoiceController uses its full ROUTES default.
    voiceController = voiceBundle.createDesktopVoiceController({ chat })
    chat.setVoiceController(voiceController)
    voiceControl = voiceBundle.createVoiceComposerControl({ button: voiceButton, chat, toast })
    if (typeof voiceController.subscribe === 'function') {
      offVoiceState = voiceController.subscribe(snap => {
        const next = snap?.startupPending ? 'preparing' : snap?.call?.status || 'idle'
        if (next !== voiceCallState) {
          voiceCallState = next
          renderStatus()
        }
      })
    }
  }

  const scroll = feed && messagesEl
    ? createScrollController({
      feed,
      messages: messagesEl,
      latestButton,
      isSelecting: () => {
        const sel = typeof document.getSelection === 'function' ? document.getSelection() : null
        return Boolean(sel && !sel.isCollapsed && feed.contains?.(sel.anchorNode))
      },
    })
    : null
  const stopSelection = trackTimelineSelection([feed], { highlightName: 'conv-text' })
  const stopResize = observeTextareaWidth(composer.box, composer.textarea)

  function syncButtons() {
    const running = chat.isRunning()
    const ready = chat.isReady()
    const switching = Boolean(modelSelector?.isSwitching?.())
    const executorAvailable = modelSelector ? modelSelector.isExecutorAvailable() : true
    const hasText = Boolean(composer.textarea.value.trim())
    const state = composer.setButtons({
      running,
      canSend: ready && !running && !sending && !switching && executorAvailable && hasText,
      sending: sending || switching,
    })
    if (composer.stopButton) composer.stopButton.disabled = !running || !ready
    return state
  }

  async function submitTyped(): Promise<void> {
    if (sending || chat.isRunning() || modelSelector?.isSwitching?.()) return
    if (!chat.isReady()) {
      composer.setNotice(t('companion.foot.connecting'), true)
      return
    }
    const submitted = composer.textarea.value
    const text = submitted.trim()
    if (!text) return
    const executor = modelSelector?.getExecutor?.() || 'pi'
    if (executor === 'codex' && !modelSelector?.isExecutorAvailable()) {
      composer.setNotice(t('companion.model.codexUnavailable'), true)
      return
    }
    if (modelSelector && !modelSelector.isExecutorAvailable()) {
      composer.setNotice(t('models.choose'), true)
      return
    }
    const sendSessionId = chat.getSessionId()
    const sendEpoch = String(chat.getEpoch())
    const sendKey = currentSessionKey()
    const startRevision = inputRevision
    const seq = ++pendingSeq
    const clientMessageId = crypto.randomUUID()
    const pending = createPendingTurn({
      localId: `pending-${seq}`,
      waitId: `pending-wait-${seq}`,
      clientMessageId,
      sessionId: sendSessionId,
      epoch: sendEpoch,
      text,
    })
    pendingTurns.push(pending)
    if (scroll) {
      scroll.state.bottom = true
      scroll.state.anchor = null
    }
    composer.setNotice('')
    sending = true
    renderMessages()
    syncButtons()
    try {
      const result = await chat.send(text, { executor, clientMessageId })
      const resSessionId = typeof result?.sessionId === 'string' && result.sessionId ? result.sessionId : sendSessionId
      const resEpoch = result?.epoch !== undefined && result?.epoch !== null && result.epoch !== '' ? String(result.epoch) : sendEpoch
      const messageId = typeof result?.messageId === 'string' && result.messageId ? result.messageId : ''
      if (disposed || currentSessionKey() !== sendKey) return
      if (resSessionId !== sendSessionId || resEpoch !== sendEpoch || !result?.ok || result.accepted === false) {
        if (removePendingTurn(pending.localId)) renderMessages()
        if (!result?.ok || result.accepted === false) {
          composer.setNotice(result?.message || t('companion.chat.sendFailed'), true)
        }
        return
      }
      const errorKey = messageId ? `${resSessionId}\0${resEpoch}\0${messageId}` : ''
      const alreadyFailed = Boolean(errorKey && recentErrors.has(errorKey))
      const stillPending = pendingTurns.includes(pending)
      if (alreadyFailed) {
        if (stillPending) removePendingTurn(pending.localId)
      } else if (stillPending) {
        acceptPendingTurn(pending, { messageId })
      }
      if (
        inputRevision === startRevision &&
        shouldClearDraftAfterSend(composer.textarea.value, submitted)
      ) {
        if (alreadyFailed) {
          const message = recentErrors.get(errorKey) ?? t('companion.chat.sendFailed')
          recentErrors.delete(errorKey)
          lastClearedSend = null
          composer.setNotice(message, true)
        } else {
          composer.textarea.value = ''
          composerBinding.fit()
          lastClearedSend = messageId
            ? { messageId, text: submitted, sessionId: resSessionId, epoch: resEpoch, inputRevision }
            : null
        }
      }
      if (stillPending) renderMessages()
    } catch (error: unknown) {
      if (!disposed && currentSessionKey() === sendKey) {
        if (removePendingTurn(pending.localId)) renderMessages()
        composer.setNotice(error instanceof Error && error.message ? error.message : t('companion.chat.sendFailed'), true)
      }
    } finally {
      if (!disposed && currentSessionKey() === sendKey) {
        sending = false
        syncButtons()
      }
    }
  }

  const composerBinding = bindComposerInteractions(composer.textarea, {
    onInput() {
      inputRevision += 1
      lastClearedSend = null
      if (!sending) composer.setNotice('')
      syncButtons()
    },
    onPasteOverflow(max) {
      composer.setNotice(t('composer.pasteOverflow', { max }), true)
    },
    onSubmit() {
      void submitTyped()
    },
    shouldPreventEnter: () => true,
  })

  composer.sendButton.addEventListener('click', () => { void submitTyped() })
  composer.stopButton?.addEventListener('click', () => {
    if (!chat.isRunning()) return
    chat.stop().catch((error: unknown) => {
      toast(error instanceof Error && error.message ? error.message : t('companion.chat.stopFailed'))
    })
  })

  const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-suggest]'))
  for (const chip of chips) {
    chip.addEventListener('click', () => {
      inputRevision += 1
      lastClearedSend = null
      composer.textarea.value = chip.dataset.suggest || ''
      composerBinding.fit()
      syncButtons()
      composer.textarea.focus?.()
    })
  }

  feedButton?.addEventListener('click', () => { void feedFish() })

  restartButton?.addEventListener('click', async () => {
    const ok = await ask(t('companion.chat.resetConfirm'))
    if (!ok || disposed) return
    try {
      await chat.reset()
      composer.setNotice('')
      toast(t('companion.chat.resetDone'))
    } catch (error: unknown) {
      toast(error instanceof Error && error.message ? error.message : t('companion.chat.resetFailed'))
    }
  })

  const onLatestClick = () => scroll?.toEnd()
  const onFeedScroll = () => scroll?.trackScroll()
  latestButton?.addEventListener('click', onLatestClick)
  feed?.addEventListener('scroll', onFeedScroll)

  const layoutObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      syncContainerAvatarLayout(feed, messagesEl, { edgePadding: 8 })
      scroll?.trackScroll()
      scroll?.restore(entries)
    })
    : null
  if (layoutObserver && feed && messagesEl) {
    layoutObserver.observe(feed)
    layoutObserver.observe(messagesEl)
  }

  function mapVisibleMessages(rawMessages: readonly HostVisibleMessage[]): CompanionHostDisplayMessage[] {
    return rawMessages.map(msg => ({
      id: msg.id ?? '',
      role: msg.role === 'fish' ? 'assistant' : msg.role,
      text: typeof msg.text === 'string' ? msg.text : '',
      completedAt: msg.at,
      streaming: msg.role === 'fish' ? Boolean(msg.streaming) : false,
      hideMeta: msg.role === 'fish' ? Boolean(msg.streaming) : false,
    }))
  }

  function renderMessages(): void {
    if (!messagesEl) return
    const raw = chat.getMessages()
    const running = chat.isRunning()
    const status = chat.getStatus()
    const mapped = mapVisibleMessages(raw)
    const nextSessionKey = currentSessionKey()
    if (lastSessionKey && nextSessionKey !== lastSessionKey) {
      for (const entry of entries.values()) entry.dispose?.()
      entries.clear()
      messagesEl.replaceChildren()
      sending = false
      pendingTurns = []
      clearPendingDraftRecovery()
      scroll?.bind({ bottom: true, scrollTop: 0, anchor: null })
    }
    lastSessionKey = nextSessionKey

    const reconciled = reconcilePendingTurns(pendingTurns, {
      sessionId: chat.getSessionId(),
      epoch: chat.getEpoch(),
      running,
      status,
      messages: raw,
    })
    pendingTurns = reconciled.turns
    const display = buildCompanionDisplayMessages(mapped, pendingTurns, waitingPhaseLabel)

    // Promote local optimistic user rows to their confirmed host IDs in place.
    for (const { localId, messageId } of reconciled.promotedPairs) {
      if (localId && messageId && entries.has(localId) && !entries.has(messageId)) {
        const existing = entries.get(localId)
        if (existing) {
          entries.delete(localId)
          entries.set(messageId, existing)
        }
      }
    }

    // Promote an existing trailing streaming row to its final message ID in place.
    const trailing = mapped.at(-1)
    if (trailing && trailing.role === 'assistant' && !trailing.streaming && entries.has('streaming') && !entries.has(trailing.id)) {
      if (!mapped.some(item => item.id === 'streaming')) {
        const existing = entries.get('streaming')
        if (existing) {
          entries.delete('streaming')
          existing.row.dataset.messageId = trailing.id
          entries.set(trailing.id, existing)
        }
      }
    }

    scroll?.capture(display)
    const speakers = resolveConversationSpeakers(display, { assistantCharacter: 'fish' })
    for (let i = 0; pendingTurns.length && i < display.length; i++) {
      if (display[i].role === 'waiting') {
        speakers[i] = { kind: 'main', character: 'fish', persona: null, continued: false, showAvatar: true }
      }
    }
    reconcileRows<CompanionDisplayRow, ConversationSpeaker, CompanionRowEntry>(messagesEl, entries, display, {
      speakers,
      live: running,
      shouldUpdate: (entry, item, info) =>
        defaultShouldUpdateRow(entry, item, info) || isPendingItem(item) !== isPendingItem(info.last),
      createRow: (item, speaker) => {
        if (item.role === 'waiting') return createWaitingRow(speaker)
        const entry = createStandardMessageRow(item, {
          speaker,
          mount: mountMessage,
          getOwnerAvatarSrc,
          renderAssistantAvatar,
          getUserLabel: () => t('timeline.me'),
          getAssistantLabel: () => petName,
          getSystemLabel: () => t('conversation.systemNotice'),
        })
        if (item.role === 'user') {
          const speakerRef = { current: speaker }
          const baseUpdateAvatar = entry.updateAvatar
          const resultEntry: CompanionRowEntry = baseUpdateAvatar
            ? {
              ...entry,
              updateAvatar: next => {
                speakerRef.current = next
                baseUpdateAvatar(next)
              },
            }
            : entry
          userAvatarSpeakers.set(resultEntry, speakerRef)
          syncUserRowPending(resultEntry.row, item)
          const baseUpdate = resultEntry.update
          resultEntry.update = (next, streaming, context) => {
            syncUserRowPending(resultEntry.row, next)
            baseUpdate(next, streaming, context)
          }
          return resultEntry
        } else if (entry.row.dataset) {
          entry.row.dataset.messageId = item.id
        }
        return entry
      },
    })

    if (emptyEl) emptyEl.hidden = display.length > 0
    messagesEl.hidden = display.length === 0
    syncContainerAvatarLayout(feed, messagesEl, { edgePadding: 8 })
    scroll?.restore(entries)
    applyPendingJumpTarget(raw)
  }

  function applyPendingJumpTarget(rawMessages: readonly HostVisibleMessage[]): void {
    if (jumpCheckHandled || disposed || !chat.isReady()) return
    const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null
    if (!storage) return
    let rawPayload: string | null = null
    try { rawPayload = storage.getItem('cf.scheduledTasks.jumpTurn') } catch { return }
    if (!rawPayload) return
    jumpCheckHandled = true
    try { storage.removeItem('cf.scheduledTasks.jumpTurn') } catch { /* ignore */ }
    let target: unknown
    try { target = JSON.parse(rawPayload) } catch { return }
    if (!isRecord(target)) return
    if (typeof target.at === 'number' && Date.now() - target.at > 30000) return
    const targetSessionId = typeof target.sessionId === 'string' ? target.sessionId : ''
    const targetEpoch = target.epoch !== undefined && target.epoch !== null ? String(target.epoch) : ''
    const targetMessageId = typeof target.targetMessageId === 'string' ? target.targetMessageId : ''
    const triggerMessageId = typeof target.triggerMessageId === 'string' ? target.triggerMessageId : ''
    const matchesSession = targetSessionId === chat.getSessionId() && targetEpoch === String(chat.getEpoch())
    const matchedMsg = matchesSession
      ? rawMessages.find(msg =>
        (targetMessageId && msg.id === targetMessageId) ||
        (triggerMessageId && (msg.id === triggerMessageId || (msg.role === 'fish' && msg.turnMessageId === triggerMessageId))))
      : undefined
    const row = matchedMsg?.id ? entries.get(matchedMsg.id)?.row : undefined
    if (!row) {
      toast(t('scheduledTasks.jumpUnavailable'))
      return
    }
    row.scrollIntoView?.({ block: 'center' })
    scroll?.remember?.()
    row.classList?.add('is-jump-highlight')
    clearTimeout(jumpHighlightTimer)
    jumpHighlightTimer = setTimeout(() => row.classList?.remove('is-jump-highlight'), 2400)
  }

  function checkPendingDraftError(): void {
    if (!lastClearedSend) return
    const { messageId, text, sessionId: targetSid, epoch: targetEpoch, inputRevision: clearedRev } = lastClearedSend
    if (chat.getSessionId() !== targetSid || String(chat.getEpoch()) !== targetEpoch) {
      lastClearedSend = null
      return
    }
    if (inputRevision !== clearedRev || composer.textarea.value !== '') {
      lastClearedSend = null
      return
    }
    const key = `${targetSid}\0${targetEpoch}\0${messageId}`
    if (!recentErrors.has(key)) return
    const message = recentErrors.get(key) ?? t('companion.chat.sendFailed')
    recentErrors.delete(key)
    lastClearedSend = null
    composer.textarea.value = text
    composerBinding.fit()
    composer.setNotice(message, true)
  }

  function handleChatChange(): void {
    if (disposed) return
    modelSelector?.syncExecutors()
    renderStatus()
    renderMessages()
    recordStatusError(chat.getStatus())
    checkPendingDraftError()
    syncButtons()
  }

  const offChat = chat.onChange(handleChatChange)

  const syncPanelFocus = (focused: boolean) => {
    chat.reportActiveSession(chat.getSessionId(), Boolean(focused))
  }
  const onOwnerAvatarChanged = (event: Event) => {
    if (disposed) return
    const detail = (event as CustomEvent<unknown>).detail
    if (!isRecord(detail) || !Object.hasOwn(detail, 'ownerAvatar')) return
    const next = resolveOwnerAvatarValue(detail.ownerAvatar)
    if (next === null) return
    ownerAvatarSeq += 1
    ownerAvatarEtag = ''
    setOwnerAvatarSrc(next)
  }
  const onPreferencesChanged = () => {
    if (disposed) return
    void hydrateOwnerAvatar(true)
  }
  const onVisibility = () => {
    if (config.reportSession) syncPanelFocus(!document.hidden)
    if (!document.hidden && routes.preferences) void hydrateOwnerAvatar()
  }
  const onFocus = () => {
    if (config.reportSession) syncPanelFocus(true)
    if (routes.preferences) void hydrateOwnerAvatar()
  }
  const onPagehide = () => {
    if (config.reportSession) syncPanelFocus(false)
    dispose()
  }
  if (config.reportSession) syncPanelFocus(!document.hidden)
  if (config.reportSession || routes.preferences) {
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
  }
  document.addEventListener('cf-owner-avatar-changed', onOwnerAvatarChanged)
  document.addEventListener('cf-preferences-changed', onPreferencesChanged)
  window.addEventListener('pagehide', onPagehide)

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearTimeout(toastTimer)
    clearTimeout(jumpHighlightTimer)
    offChat?.()
    offVoiceState?.()
    confirmOkEl?.removeEventListener('click', onConfirmOk)
    confirmCancelEl?.removeEventListener('click', onConfirmCancel)
    document.removeEventListener('keydown', onConfirmKey)
    latestButton?.removeEventListener('click', onLatestClick)
    feed?.removeEventListener('scroll', onFeedScroll)
    document.removeEventListener('visibilitychange', onVisibility)
    document.removeEventListener('cf-owner-avatar-changed', onOwnerAvatarChanged)
    document.removeEventListener('cf-preferences-changed', onPreferencesChanged)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('pagehide', onPagehide)
    layoutObserver?.disconnect()
    stopSelection?.()
    stopResize?.()
    composerBinding?.dispose()
    modelSelector?.dispose()
    voiceControl?.dispose()
    if (voiceController) {
      void voiceController.dispose?.().catch(() => {})
      voiceController = null
    }
    chat.dispose()
    pendingTurns = []
    for (const entry of entries.values()) entry.dispose?.()
    entries.clear()
    if (confirmResolve) confirmResolve(false)
  }

  handleChatChange()
  void hydrateState()
  if (routes.preferences && !hasInitialOwnerAvatar) void hydrateOwnerAvatar()
  void chat.ensure()

  return { chat, composer, modelSelector, hydrateState, feedFish, dispose }
}

if (typeof window !== 'undefined' && window.__CHONKYFISH_COMPANION__) {
  window.__chonkyfishCompanionPage = mountCompanionPage(window.__CHONKYFISH_COMPANION__)
}
