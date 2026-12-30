import { syncLocale, t } from '../i18n.js'
import { mountMessage } from '../conversation/markdown.jsx'
import { createStandardMessageRow, applyMessageAvatar } from '../conversation/row.js'
import { resolveConversationSpeakers } from '../conversation/algorithms/avatar-layout.js'
import { createScrollController, defaultShouldUpdateRow, reconcileRows, syncContainerAvatarLayout, trackTimelineSelection } from '../conversation/timeline.js'
import { bindComposerInteractions, createComposerElement, observeTextareaWidth, shouldClearDraftAfterSend } from '../conversation/composer.js'
import { acceptPendingTurn, buildCompanionDisplayMessages, createPendingTurn, reconcilePendingTurns } from './algorithms/pending-turn.ts'
import { createCompanionChat } from './chat-bridge.js'
import { createModelSelector } from './model-selector.js'

const STYLE_ID = 'cf-companion-style'
const SPRITE_ID = 'cf-companion-file-icons'
const STYLE_TEXT = typeof __COMPANION_CSS__ === 'string' ? __COMPANION_CSS__ : ''
const ICON_SPRITE_TEXT = typeof __COMPANION_ICONS__ === 'string' ? __COMPANION_ICONS__ : ''

function injectStyles() {
  if (typeof document === 'undefined' || !STYLE_TEXT) return
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_TEXT
  document.head.appendChild(style)
}

function injectIconSprite() {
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

function createVoiceButton(disabled) {
  const btn = document.createElement('button')
  btn.id = 'voice-button'
  btn.className = 'cf-companion-voice'
  btn.type = 'button'
  btn.disabled = Boolean(disabled)
  btn.setAttribute('aria-label', t('companion.voice.start'))
  btn.setAttribute('title', t('companion.voice.start'))
  btn.setAttribute('aria-pressed', 'false')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const rect = document.createElementNS(svg.namespaceURI, 'rect')
  rect.setAttribute('x', '9')
  rect.setAttribute('y', '2')
  rect.setAttribute('width', '6')
  rect.setAttribute('height', '12')
  rect.setAttribute('rx', '3')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', 'M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8')
  svg.append(rect, path)
  btn.append(svg)
  return btn
}

function createModelSelectElement() {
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

function defaultPetState() {
  return { name: t('companion.defaultName'), balance: 128, ledger: [] }
}

export function mountCompanionPage(config = globalThis.__CHONKYFISH_COMPANION__ || {}, {
  fetcher = (...args) => globalThis.fetch(...args),
  EventSourceCtor = globalThis.EventSource,
  voiceBundle = globalThis.ChonkyFishVoiceBundle,
} = {}) {
  injectStyles()
  injectIconSprite()
  syncLocale(config)

  const get = id => document.getElementById(id)
  const avatarSrc = typeof config.assets?.avatar === 'string' ? config.assets.avatar : ''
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
  const feedButton = get('feed-button')
  const restartButton = get('restart-button')
  const toastEl = get('toast')
  const confirmEl = get('dfy-confirm')
  const confirmTextEl = get('dfy-confirm-text')
  const confirmOkEl = get('dfy-confirm-ok')
  const confirmCancelEl = get('dfy-confirm-cancel')

  let petName = t('companion.defaultName')
  let petState = defaultPetState()
  let panelGeneration = 0
  let stateLoaded = false
  let feeding = false
  let toastTimer = null
  let confirmResolve = null
  let sending = false
  let inputRevision = 0
  let lastClearedSend = null
  const recentErrors = new Map()
  let lastSessionKey = ''
  let voiceCallState = 'idle'
  let disposed = false
  let jumpHighlightTimer = null
  let jumpCheckHandled = false
  let pendingSeq = 0
  let pendingTurns = []
  const entries = new Map()

  const renderAssistantAvatar = () => {
    const img = document.createElement('img')
    img.src = avatarSrc
    img.alt = ''
    img.setAttribute('aria-hidden', 'true')
    img.draggable = false
    return img
  }

  const waitingPhaseLabel = phase => (
    phase === 'running'
      ? t('companion.presence.thinking')
      : phase === 'accepted'
        ? t('companion.chat.waitingReply')
        : t('composer.sending')
  )

  function removePendingTurn(localId) {
    const next = pendingTurns.filter(turn => turn.localId !== localId)
    if (next.length === pendingTurns.length) return false
    pendingTurns = next
    return true
  }

  function syncUserRowPending(row, item) {
    const isPending = Boolean(item.pending)
    row.classList?.toggle('is-pending', isPending)
    if (row.dataset) {
      row.dataset.messageId = item.id
      if (isPending) row.dataset.pending = 'true'
      else delete row.dataset.pending
    }
    if (isPending) row.setAttribute?.('aria-busy', 'true')
    else row.removeAttribute?.('aria-busy')
  }

  function createWaitingRow(speaker) {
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
    const path = document.createElementNS(svg.namespaceURI, 'path')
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
      update(next) {
        row.dataset.phase = next.status || 'sending'
        label.textContent = next.text
      },
    }
  }

  const currentSessionKey = () => `${chat.getSessionId()}\0${String(chat.getEpoch())}`

  function clearPendingDraftRecovery() {
    lastClearedSend = null
    recentErrors.clear()
  }

  function recordStatusError(status) {
    const err = status?.error
    const msgId = typeof err?.messageId === 'string' && err.messageId ? err.messageId : ''
    if (!msgId) return
    const sid = chat.getSessionId()
    const ep = String(chat.getEpoch())
    if (!sid || ep === '') return
    const key = `${sid}\0${ep}\0${msgId}`
    const message = typeof err.message === 'string' && err.message.trim()
      ? err.message
      : (typeof err.code === 'string' && err.code ? err.code : t('companion.chat.sendFailed'))
    recentErrors.set(key, message)
    if (recentErrors.size > 16) {
      recentErrors.delete(recentErrors.keys().next().value)
    }
  }

  function toast(message) {
    if (!toastEl || !message) return
    toastEl.textContent = String(message)
    toastEl.classList.add('show')
    clearTimeout(toastTimer)
    clearTimeout(jumpHighlightTimer)
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600)
  }

  function updatePetNameUI() {
    if (emptyTitleEl) emptyTitleEl.textContent = t('companion.chat.emptyTitle', { name: petName })
  }

  function updateBalanceUI() {
    const raw = Number(petState?.balance)
    const balance = Number.isFinite(raw) ? raw : 128
    if (topBalanceEl) topBalanceEl.textContent = balance.toLocaleString('zh-CN')
  }

  function syncFeedButton() {
    if (feedButton) feedButton.disabled = Boolean(!stateBridge?.endpoint || feeding)
  }

  // Matches app/desktop/modules/panel-state.js: GET returns { generation, state } or {}.
  async function hydrateState() {
    if (!stateBridge?.endpoint || typeof fetcher !== 'function') return false
    try {
      const response = await fetcher(stateBridge.endpoint, { cache: 'no-store' })
      if (!response.ok) return false
      const payload = await response.json().catch(() => null)
      if (disposed || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false
      if (payload.state && typeof payload.state === 'object' && !Array.isArray(payload.state)) {
        panelGeneration = Number.isSafeInteger(payload.generation) && payload.generation >= 0 ? payload.generation : 0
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
  async function feedFish() {
    if (!stateBridge?.endpoint || feeding) {
      if (!stateBridge?.endpoint) toast(t('companion.pet.stateUnavailable'))
      return
    }
    feeding = true
    syncFeedButton()
    try {
      if (!stateLoaded) {
        const loaded = await hydrateState()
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
      const nextState = {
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
      if (response.status === 204) {
        panelGeneration += 1
        petState = nextState
        updateBalanceUI()
        toast(t('companion.pet.feedDone'))
        return
      }
      if (response.status === 409) {
        await hydrateState()
        toast(t('companion.pet.feedConflict'))
        return
      }
      const payload = await response.json().catch(() => null)
      throw new Error(payload?.error?.code || payload?.error || t('companion.pet.feedFailed'))
    } catch (error) {
      toast(error?.message || t('companion.pet.feedFailed'))
    } finally {
      feeding = false
      syncFeedButton()
    }
  }

  function ask(message) {
    if (!confirmEl || !confirmTextEl || !confirmOkEl || !confirmCancelEl) {
      return Promise.resolve(false)
    }
    if (confirmResolve) confirmResolve(false)
    confirmTextEl.textContent = message
    confirmEl.hidden = false
    confirmOkEl.focus?.()
    return new Promise(resolve => {
      confirmResolve = value => {
        confirmResolve = null
        confirmEl.hidden = true
        resolve(Boolean(value))
      }
    })
  }

  const onConfirmOk = () => confirmResolve?.(true)
  const onConfirmCancel = () => confirmResolve?.(false)
  const onConfirmKey = event => {
    if (!confirmResolve) return
    if (event.key === 'Escape') { event.preventDefault(); confirmResolve(false) }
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
  function renderStatus() {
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
    if (['preparing', 'connected', 'ending'].includes(voiceCallState)) {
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

  let modelSelector = null
  const modelSelect = config.modelsEnabled ? (get('desktop-model-select') || createModelSelectElement()) : null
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
    toolsStart: modelSelect ? [...(!get('desktop-model-select') ? [modelSelect] : []), effortSelect] : [],
    toolsEnd: voiceButton ? [voiceButton] : [],
  })
  if (composerMount) composerMount.replaceChildren(composer.root)

  modelSelector = config.modelsEnabled
    ? createModelSelector({
      select: modelSelect, effortSelect,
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
      return Promise.reject(Object.assign(new Error(t('companion.model.switching')), { code: 'MODEL_SWITCHING', outcome: 'not_applied' }))
    }
    const executor = options && 'executor' in options && options.executor !== undefined
      ? options.executor
      : (modelSelector?.getExecutor?.() || 'pi')
    if (executor === 'codex' && !modelSelector?.isExecutorAvailable()) {
      return Promise.reject(Object.assign(new Error(t('companion.model.codexUnavailable')), { code: 'CODEX_UNAVAILABLE', outcome: 'not_applied' }))
    }
    if (modelSelector && !modelSelector.isExecutorAvailable()) {
      return Promise.reject(Object.assign(new Error(t('models.choose')), { code: 'MODEL_UNAVAILABLE', outcome: 'not_applied' }))
    }
    return baseSend(text, {
      executor,
      selection: modelSelector?.getSelection(),
      ...(options?.clientMessageId && { clientMessageId: options.clientMessageId }),
    })
  }

  let voiceController = null
  let voiceControl = null
  let offVoiceState = null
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

  const scroll = createScrollController({
    feed,
    messages: messagesEl,
    latestButton,
    isSelecting: () => {
      const sel = typeof document.getSelection === 'function' ? document.getSelection() : null
      return Boolean(sel && !sel.isCollapsed && feed?.contains?.(sel.anchorNode))
    },
  })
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

  async function submitTyped() {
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
    scroll.state.bottom = true
    scroll.state.anchor = null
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
          const message = recentErrors.get(errorKey)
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
    } catch (error) {
      if (!disposed && currentSessionKey() === sendKey) {
        if (removePendingTurn(pending.localId)) renderMessages()
        composer.setNotice(error?.message || t('companion.chat.sendFailed'), true)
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
    chat.stop().catch(error => {
      toast(error?.message || t('companion.chat.stopFailed'))
    })
  })

  const chips = Array.from(document.querySelectorAll('[data-suggest]'))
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
    } catch (error) {
      toast(error?.message || t('companion.chat.resetFailed'))
    }
  })

  const onLatestClick = () => scroll.toEnd()
  const onFeedScroll = () => scroll.trackScroll()
  latestButton?.addEventListener('click', onLatestClick)
  feed?.addEventListener('scroll', onFeedScroll)

  const layoutObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      syncContainerAvatarLayout(feed, messagesEl, { edgePadding: 8 })
      scroll.trackScroll()
      scroll.restore(entries)
    })
    : null
  if (layoutObserver && feed && messagesEl) {
    layoutObserver.observe(feed)
    layoutObserver.observe(messagesEl)
  }

  function mapVisibleMessages(rawMessages) {
    return rawMessages.map(msg => ({
      id: msg.id,
      role: msg.role === 'fish' ? 'assistant' : msg.role,
      text: typeof msg.text === 'string' ? msg.text : '',
      completedAt: msg.at,
      streaming: Boolean(msg.streaming),
      hideMeta: Boolean(msg.streaming),
    }))
  }

  function renderMessages() {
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
      scroll.bind({ bottom: true, scrollTop: 0, anchor: null })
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
        entries.delete(localId)
        entries.set(messageId, existing)
      }
    }

    // Promote an existing trailing streaming row to its final message ID in place.
    const trailing = mapped.at(-1)
    if (trailing && trailing.role === 'assistant' && !trailing.streaming && entries.has('streaming') && !entries.has(trailing.id)) {
      if (!mapped.some(item => item.id === 'streaming')) {
        const existing = entries.get('streaming')
        entries.delete('streaming')
        existing.row.dataset.messageId = trailing.id
        entries.set(trailing.id, existing)
      }
    }

    scroll.capture(display)
    const speakers = resolveConversationSpeakers(display, { assistantCharacter: 'fish' })
    for (let i = 0; pendingTurns.length && i < display.length; i++) {
      if (display[i].role === 'waiting') {
        speakers[i] = { kind: 'main', character: 'fish', persona: null, continued: false, showAvatar: true }
      }
    }
    reconcileRows(messagesEl, entries, display, {
      speakers,
      live: running,
      shouldUpdate: (entry, item, info) => defaultShouldUpdateRow(entry, item, info) ||
        Boolean(item.pending) !== Boolean(info.last?.pending),
      createRow: (item, speaker) => {
        if (item.role === 'waiting') return createWaitingRow(speaker)
        const entry = createStandardMessageRow(item, {
          speaker,
          mount: mountMessage,
          renderAssistantAvatar,
          getUserLabel: () => t('timeline.me'),
          getAssistantLabel: () => petName,
          getSystemLabel: () => t('conversation.systemNotice'),
        })
        if (item.role === 'user') {
          syncUserRowPending(entry.row, item)
          const baseUpdate = entry.update
          entry.update = (next, streaming, context) => {
            syncUserRowPending(entry.row, next)
            baseUpdate(next, streaming, context)
          }
        } else if (entry?.row?.dataset) {
          entry.row.dataset.messageId = item.id
        }
        return entry
      },
    })

    if (emptyEl) emptyEl.hidden = display.length > 0
    if (messagesEl) messagesEl.hidden = display.length === 0
    syncContainerAvatarLayout(feed, messagesEl, { edgePadding: 8 })
    scroll.restore(entries)
    applyPendingJumpTarget(raw)
  }

  function applyPendingJumpTarget(rawMessages) {
    if (jumpCheckHandled || disposed || !chat.isReady()) return
    const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null
    if (!storage) return
    let rawPayload = null
    try { rawPayload = storage.getItem('cf.scheduledTasks.jumpTurn') } catch { return }
    if (!rawPayload) return
    jumpCheckHandled = true
    try { storage.removeItem('cf.scheduledTasks.jumpTurn') } catch { /* ignore */ }
    let target
    try { target = JSON.parse(rawPayload) } catch { return }
    if (!target || typeof target !== 'object') return
    if (typeof target.at === 'number' && Date.now() - target.at > 30000) return
    const matchesSession = target.sessionId === chat.getSessionId() && String(target.epoch) === String(chat.getEpoch())
    const matchedMsg = matchesSession && Array.isArray(rawMessages)
      ? rawMessages.find(msg =>
        (target.targetMessageId && msg.id === target.targetMessageId) ||
        (target.triggerMessageId && (msg.id === target.triggerMessageId || msg.turnMessageId === target.triggerMessageId)))
      : null
    const row = matchedMsg && entries.get(matchedMsg.id)?.row
    if (!row) {
      toast(t('scheduledTasks.jumpUnavailable'))
      return
    }
    row.scrollIntoView?.({ block: 'center' })
    scroll.remember?.()
    row.classList?.add('is-jump-highlight')
    clearTimeout(jumpHighlightTimer)
    jumpHighlightTimer = setTimeout(() => row.classList?.remove('is-jump-highlight'), 2400)
  }

  function checkPendingDraftError() {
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
    const message = recentErrors.get(key)
    recentErrors.delete(key)
    lastClearedSend = null
    composer.textarea.value = text
    composerBinding.fit()
    composer.setNotice(message, true)
  }

  function handleChatChange() {
    if (disposed) return
    modelSelector?.syncExecutors()
    renderStatus()
    renderMessages()
    recordStatusError(chat.getStatus())
    checkPendingDraftError()
    syncButtons()
  }

  const offChat = chat.onChange(handleChatChange)

  const syncPanelFocus = focused => {
    chat.reportActiveSession(chat.getSessionId(), Boolean(focused))
  }
  const onVisibility = () => syncPanelFocus(!document.hidden)
  const onFocus = () => syncPanelFocus(true)
  const onPagehide = () => {
    if (config.reportSession) syncPanelFocus(false)
    dispose()
  }
  if (config.reportSession) {
    syncPanelFocus(!document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
  }
  window.addEventListener('pagehide', onPagehide)

  function dispose() {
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
  void chat.ensure()

  return { chat, composer, modelSelector, hydrateState, feedFish, dispose }
}

if (typeof window !== 'undefined' && window.__CHONKYFISH_COMPANION__) {
  window.__chonkyfishCompanionPage = mountCompanionPage(window.__CHONKYFISH_COMPANION__)
}
