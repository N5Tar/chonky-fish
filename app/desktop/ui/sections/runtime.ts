/** 每个桌面文档只挂载一个独立页，接口由宿主按启用状态注入。 */
interface DesktopSectionConfig {
  readonly view: string
  readonly locale?: string
  readonly messages?: Readonly<Record<string, string>>
  readonly endpoint?: string
  readonly panelStateKey: string
  readonly defaultPanelPrompt: string
  readonly profileDirectory?: string
  readonly profileOverviewFile: string
}

interface PanelLedgerItem {
  title: string
  amount: number
  date: string
  id: number
}

interface PanelState {
  name: string
  prompt: string
  profileDirectory: string
  balance: number
  ledger: PanelLedgerItem[]
  [key: string]: unknown
}

interface DiaryListPayload {
  ok?: boolean
  dates?: string[]
  content?: string
}

interface SocialConversationRef {
  type?: string
  id?: string
  guildId?: string
}

interface SocialTransportInfo {
  connects?: number
  lastReason?: string
  health?: string
  pings?: number
  pongs?: number
  pongTimeouts?: number
  lastPongAt?: number
  lastPongRttMs?: number
}

interface SocialConnectionConfig {
  id: string
  platform: string
  provider: string
  enabled?: boolean
  endpoint?: string
  tokenEnv?: string
  clientId?: string
  clientSecret?: string
  clientSecretSet?: boolean
  robotCode?: string
}

interface SocialConnectionLive {
  connectionId: string
  platform: string
  provider?: string
  status?: string
  reason?: string
  endpoint?: string
  tokenEnv?: string
  clientId?: string
  clientSecretSet?: boolean
  robotCode?: string
  identity?: { displayName?: string; protocolUserId?: string }
  owner?: { bound?: boolean; available?: boolean }
  connection?: SocialTransportInfo
  inbound?: {
    callback?: number
    accepted?: number
    duplicate?: number
    ignored?: number
    rejected?: number
    reasons?: Record<string, number>
  }
}

type SocialConnectionRow = SocialConnectionLive & Partial<Omit<SocialConnectionConfig, 'platform'>>

interface SocialNoticeItem {
  connectionId: string
  conversation?: SocialConversationRef
  unreadCount?: number
  mentionsSelf?: boolean
  hasGap?: boolean
}

interface SocialIdentityRecord {
  identity?: { connectionId: string }
  pending?: { displayName?: string; protocolUserId?: string } | null
}

interface SocialReplyItem {
  status?: string
  errorCode?: string
}

interface SocialPayload {
  ok?: boolean
  error?: string
  configError?: string
  configPath?: string
  config?: { version?: number; connections?: SocialConnectionConfig[] } | null
  connections?: SocialConnectionLive[]
  notices?: SocialNoticeItem[]
  identities?: SocialIdentityRecord[]
  bridge?: {
    targetSessionId?: string
    available?: boolean
    pending?: boolean
    reason?: string
    lastError?: string
    error?: string
    replies?: SocialReplyItem[]
  }
  result?: { status?: string; code?: string; expiresAt?: number }
}

interface SocialPairCode {
  code: string
  expiresAt: number
}

interface SocialPlatformMeta {
  readonly id: string
  readonly name: string
  readonly mark: string
  readonly description: string
  readonly available: boolean
}

function mountDesktopSection(wrap: HTMLElement, config: DesktopSectionConfig): void {
  'use strict'

  const { view, endpoint } = config
  const locale = typeof config.locale === 'string' && config.locale ? config.locale : 'zh-CN'
  const sectionMessages: Readonly<Record<string, string>> = config.messages && typeof config.messages === 'object' ? config.messages : {}
  function tr(key: string, params?: Readonly<Record<string, unknown>>): string {
    const raw = Object.hasOwn(sectionMessages, key) ? sectionMessages[key] : key
    if (!params || raw.indexOf('{') === -1) return raw
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
      if (!Object.hasOwn(params, name)) return match
      const value = params[name]
      return value != null ? String(value) : match
    })
  }
  const $ = (id: string): HTMLElement | null => wrap.querySelector('#' + id)
  const $input = (id: string): HTMLInputElement | null => wrap.querySelector<HTMLInputElement>('#' + id)
  const $select = (id: string): HTMLSelectElement | null => wrap.querySelector<HTMLSelectElement>('#' + id)
  const $button = (id: string): HTMLButtonElement | null => wrap.querySelector<HTMLButtonElement>('#' + id)
  const $$ = (selector: string): NodeListOf<HTMLElement> => wrap.querySelectorAll<HTMLElement>(selector)

  function clearNode(node: Node | null): void {
    while (node && node.firstChild) node.removeChild(node.firstChild)
  }

  function makeEl(tag: string, className?: string, text?: string): HTMLElement {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function focusNode(node: Element | null): void {
    if (node && 'focus' in node && typeof node.focus === 'function') {
      try { node.focus() } catch { /* best effort */ }
    }
  }

  let toastTimer: ReturnType<typeof setTimeout> | null = null
  function toast(message: string): void {
    const el = $('toast')
    if (!el) return
    el.textContent = message
    el.classList.add('show')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { el.classList.remove('show') }, 2200)
  }

  /* ------------------------------------------------------------- confirm */

  const confirmEl = $('dfy-confirm')
  const confirmText = $('dfy-confirm-text')
  const confirmOk = $button('dfy-confirm-ok')
  const confirmCancel = $button('dfy-confirm-cancel')
  let confirmResolve: ((value: boolean) => void) | null = null
  let confirmReturnFocus: Element | null = null

  function ask(message: string): Promise<boolean> {
    confirmReturnFocus = document.activeElement
    if (confirmText) confirmText.textContent = message
    if (confirmEl) confirmEl.hidden = false
    return new Promise(resolve => {
      confirmResolve = (value: boolean) => {
        if (confirmEl) confirmEl.hidden = true
        confirmResolve = null
        focusNode(confirmReturnFocus)
        confirmReturnFocus = null
        resolve(value)
      }
      focusNode(confirmOk)
    })
  }
  function finishConfirm(value: boolean): void {
    if (confirmResolve) confirmResolve(value)
  }
  function onConfirmKeydown(event: KeyboardEvent): void {
    if (!confirmResolve || !confirmEl) return
    if (event.key === 'Escape') {
      event.preventDefault()
      finishConfirm(false)
      return
    }
    if (event.key !== 'Tab') return
    const nodes = confirmEl.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    const focusables: HTMLButtonElement[] = []
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getClientRects().length) focusables.push(nodes[i])
    }
    if (!focusables.length) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    const inside = active !== null && focusables.some(node => node === active)
    if (event.shiftKey && (active === first || !inside)) {
      event.preventDefault()
      focusNode(last)
    } else if (!event.shiftKey && (active === last || !inside)) {
      event.preventDefault()
      focusNode(first)
    }
  }
  document.addEventListener('keydown', onConfirmKeydown)
  confirmOk?.addEventListener('click', () => finishConfirm(true))
  confirmCancel?.addEventListener('click', () => finishConfirm(false))

  if (view === 'diary') { mountDiary(); return }
  if (view === 'social') { mountSocial(); return }

  // 钱包和人格共用同一份面板状态，写入时保留其他字段与版本校验。
  const KEY = config.panelStateKey
  let fileSaveTimer: ReturnType<typeof setTimeout> | null = null
  let stateGeneration = 0
  let fileWriteQueue: Promise<unknown> = Promise.resolve()

  function defaults(): PanelState {
    return {
      name: '大肥鱼',
      prompt: config.defaultPanelPrompt,
      profileDirectory: config.profileDirectory || '',
      balance: 128,
      ledger: [{ title: tr('companion.section.wallet.initialTitle'), amount: 128, date: tr('companion.section.wallet.initialDate'), id: 1 }],
    }
  }

  function readStored(): string | null {
    try { return localStorage.getItem(KEY) } catch { return null }
  }

  let state: PanelState
  try {
    const rawText = readStored()
    const raw: unknown = rawText ? JSON.parse(rawText) : null
    const base = defaults()
    state = raw && typeof raw === 'object' ? Object.assign(base, raw) : base
    if (!Array.isArray(state.ledger)) state = defaults()
  } catch {
    state = defaults()
  }

  function saveLocal(): void {
    try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* storage full or blocked */ }
  }

  function putPanelState(payload: PanelState): Promise<Response> {
    return fetch(endpoint || '', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, generation: stateGeneration, savedAt: new Date().toISOString(), state: payload }),
    }).then(response => {
      if (response.status === 204) stateGeneration += 1
      return response
    })
  }

  function scheduleFileSave(delay?: number): void {
    if (!endpoint || typeof fetch !== 'function') return
    if (fileSaveTimer) clearTimeout(fileSaveTimer)
    fileSaveTimer = setTimeout(() => {
      fileSaveTimer = null
      fileWriteQueue = fileWriteQueue.then(() => putPanelState(state).then(response => {
        if (response.status === 409) return hydrateFromFile()
        return undefined
      })).catch(() => { /* the file may be unavailable; localStorage remains the cache */ })
    }, delay === undefined ? 250 : delay)
  }

  function save(): void {
    saveLocal()
    scheduleFileSave()
  }

  function hydrateFromFile(): Promise<void> | undefined {
    if (!endpoint || typeof fetch !== 'function') return
    return fetch(endpoint, { cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then((payload: { state?: unknown; generation?: unknown } | null) => {
        if (!payload || !payload.state || typeof payload.state !== 'object') {
          scheduleFileSave(0)
          return
        }
        if (typeof payload.generation === 'number' && Number.isSafeInteger(payload.generation) && payload.generation >= 0) {
          stateGeneration = payload.generation
        }
        const merged = defaults()
        for (const [key, value] of Object.entries(payload.state)) merged[key] = value
        if (!Array.isArray(merged.ledger)) {
          scheduleFileSave(0)
          return
        }
        state = merged
        saveLocal()
        renderPersona()
        renderWallet()
      }).catch(() => { /* bootstrap unavailable or route offline: localStorage only */ })
  }

  /* ------------------------------------------------------------- persona */

  function renderPersona(): void {
    const name = $input('fish-name')
    const prompt = wrap.querySelector<HTMLTextAreaElement>('#fish-prompt')
    if (!name || !prompt) return
    name.value = state.name
    prompt.value = state.prompt
    const directory = $input('fish-profile-directory')
    const directoryHint = $('fish-profile-directory-default')
    const defaultDirectory = defaults().profileDirectory
    if (directory) directory.value = typeof state.profileDirectory === 'string' && state.profileDirectory.trim() ? state.profileDirectory : defaultDirectory
    if (directoryHint) directoryHint.textContent = tr('companion.section.settings.profileDirDefaultRuntime', { dir: defaultDirectory || tr('companion.section.settings.defaultDirFallback') })
    const overviewFile = $('fish-profile-overview-file')
    if (overviewFile) overviewFile.textContent = config.profileOverviewFile
  }

  function persistPersona(next: Pick<PanelState, 'name' | 'prompt' | 'profileDirectory'>, successMessage: string): void {
    if (!endpoint) { toast(tr('companion.section.settings.serviceUnavailable')); return }
    if (fileSaveTimer) { clearTimeout(fileSaveTimer); fileSaveTimer = null }
    const saveButton = $button('save-persona')
    const resetButton = $button('reset-persona')
    if (saveButton) saveButton.disabled = true
    if (resetButton) resetButton.disabled = true
    fileWriteQueue = fileWriteQueue.then(() => putPanelState(Object.assign({}, state, next)))
      .then(response => {
        if (!response.ok) return response.text().then(text => {
          let message = tr('companion.section.settings.saveFailedDefault')
          try {
            const result: unknown = JSON.parse(text)
            if (result && typeof result === 'object' && 'error' in result) {
              const err = result.error
              if (typeof err === 'string') message = err
              else if (err && typeof err === 'object' && 'code' in err) {
                if (err.code === 'STALE_TARGET') message = tr('companion.section.settings.saveFailedStale')
                else if (err.code === 'MIGRATION_BUSY') message = tr('companion.section.settings.saveFailedBusy')
              }
            }
          } catch { /* keep default message */ }
          throw new Error(message)
        })
        Object.assign(state, next)
        saveLocal()
        renderPersona()
        toast(successMessage)
        return undefined
      })
      .catch((error: unknown) => {
        toast((error instanceof Error && error.message) || tr('companion.section.settings.saveFailedRetry'))
      })
      .finally(() => {
        if (saveButton) saveButton.disabled = false
        if (resetButton) resetButton.disabled = false
      })
  }

  $button('save-persona')?.addEventListener('click', () => {
    const name = ($input('fish-name')?.value || '').trim()
    if (!name) { toast(tr('companion.section.settings.nameRequired')); return }
    const prompt = (wrap.querySelector<HTMLTextAreaElement>('#fish-prompt')?.value || '').trim()
    const profileDirectory = ($input('fish-profile-directory')?.value || '').trim() || defaults().profileDirectory
    persistPersona({ name, prompt, profileDirectory }, tr('companion.section.settings.savedToast'))
  })
  $button('reset-persona')?.addEventListener('click', () => {
    const d = defaults()
    persistPersona({ name: d.name, prompt: d.prompt, profileDirectory: d.profileDirectory }, tr('companion.section.settings.resetToast'))
  })

  /* -------------------------------------------------------------- wallet */

  function renderWallet(): void {
    const big = $('wallet-big')
    if (big) big.replaceChildren(state.balance.toLocaleString(locale) + ' ', makeEl('i', undefined, tr('companion.pet.shellUnit')))
    const list = $('ledger-list')
    if (!list) return
    list.innerHTML = ''
    if (!state.ledger.length) {
      list.append(makeEl('div', 'cf-ledger-empty', tr('companion.section.wallet.ledgerEmpty')))
      return
    }
    for (const item of state.ledger.slice(0, 15)) {
      const row = makeEl('div', 'cf-ledger-row')
      const main = document.createElement('span')
      main.append(makeEl('span', undefined, item.title), makeEl('small', undefined, '  ' + item.date))
      const amount = makeEl('b', item.amount < 0 ? 'negative' : '', (item.amount > 0 ? '+' : '') + item.amount)
      row.append(main, amount)
      list.append(row)
    }
  }

  function transact(amount: number, title: string): boolean {
    if (amount < 0 && state.balance + amount < 0) {
      toast(tr('companion.section.wallet.insufficient'))
      return false
    }
    state.balance += amount
    state.ledger.unshift({
      title,
      amount,
      date: new Date().toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
      id: Date.now(),
    })
    if (state.ledger.length > 40) state.ledger = state.ledger.slice(0, 40)
    save()
    renderWallet()
    toast(amount > 0 ? tr('companion.section.wallet.receivedToast', { amount }) : tr('companion.section.wallet.boughtToast', { item: title }))
    return true
  }

  $$('[data-add]').forEach(button => {
    button.addEventListener('click', () => { transact(Number(button.dataset.add), tr('companion.section.wallet.allowanceEntry')) })
  })
  $$('[data-spend]').forEach(button => {
    button.addEventListener('click', () => { transact(-Number(button.dataset.spend), button.dataset.item || '') })
  })
  $button('custom-add')?.addEventListener('click', () => {
    const input = $input('custom-money')
    const amount = Number(input?.value)
    if (!input || !Number.isInteger(amount) || amount < 1 || amount > 10000) {
      toast(tr('companion.section.wallet.invalidAmount'))
      return
    }
    if (transact(amount, tr('companion.section.wallet.allowanceEntry'))) input.value = ''
  })
  $button('clear-ledger')?.addEventListener('click', () => {
    ask(tr('companion.section.wallet.confirmClear')).then(ok => {
      if (!ok) return
      state.ledger = []
      save()
      renderWallet()
      toast(tr('companion.section.wallet.clearedToast'))
    })
  })

  renderPersona()
  renderWallet()
  hydrateFromFile()
  window.addEventListener('chonkyfish:migration-complete', hydrateFromFile)

  function mountDiary() {
    const diaryDates = $('diary-dates')
    const diaryCount = $('diary-count')
    const diaryTitle = $('diary-title')
    const diaryBody = $('diary-body')
    let diaryRequest = 0
    let diarySelected = ''

    function diaryMessage(text: string, isError: boolean): void {
      if (!diaryDates) return
      clearNode(diaryDates)
      diaryDates.appendChild(makeEl('div', isError ? 'cf-diary-error' : 'cf-diary-empty', text))
    }

    function markDiarySelection(): void {
      if (!diaryDates) return
      const buttons = diaryDates.querySelectorAll<HTMLElement>('[data-diary-date]')
      for (let i = 0; i < buttons.length; i += 1) {
        buttons[i].classList.toggle('active', buttons[i].dataset.diaryDate === diarySelected)
      }
    }

    function loadDiary(date: string): void {
      if (!endpoint || typeof fetch !== 'function') {
        diaryMessage(tr('companion.section.diary.serviceUnavailable'), true)
        return
      }
      diarySelected = date
      markDiarySelection()
      if (diaryTitle) diaryTitle.textContent = tr('companion.section.diary.entryTitle', { date })
      if (diaryBody) diaryBody.textContent = tr('companion.section.diary.loadingEntry')
      const request = ++diaryRequest
      fetch(endpoint + '?date=' + encodeURIComponent(date), { cache: 'no-store' })
        .then(response => response.json().catch(() => null).then((payload: DiaryListPayload | null) => ({ ok: response.ok, payload })))
        .then(result => {
          if (request !== diaryRequest) return
          if (!result.ok || !result.payload || result.payload.ok !== true) throw new Error('read-failed')
          if (diaryBody) diaryBody.textContent = result.payload.content || tr('companion.section.diary.emptyEntry')
        }).catch(() => {
          if (request !== diaryRequest) return
          if (diaryBody) diaryBody.textContent = tr('companion.section.diary.readEntryFailed')
        })
    }

    function renderDiaryDates(payload: DiaryListPayload | null): void {
      const dates = payload && Array.isArray(payload.dates) ? payload.dates : []
      if (diaryCount) diaryCount.textContent = String(dates.length)
      if (!diaryDates) return
      clearNode(diaryDates)
      if (!dates.length) {
        if (diaryTitle) diaryTitle.textContent = tr('companion.section.diary.emptyTitle')
        if (diaryBody) diaryBody.textContent = ''
        diaryMessage(tr('companion.section.diary.emptyHint'), false)
        return
      }
      for (const date of dates) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'cf-diary-date'
        button.dataset.diaryDate = date
        button.textContent = date
        button.addEventListener('click', () => loadDiary(date))
        diaryDates.appendChild(button)
      }
      if (diarySelected && !dates.includes(diarySelected)) diarySelected = ''
      loadDiary(diarySelected || dates[0])
    }

    function renderDiary(): void {
      if (!endpoint || typeof fetch !== 'function') {
        diaryMessage(tr('companion.section.diary.serviceUnavailable'), true)
        return
      }
      const request = ++diaryRequest
      if (diaryDates && !diaryDates.firstChild) {
        diaryDates.appendChild(makeEl('div', 'cf-diary-empty', tr('companion.section.diary.loadingList')))
      }
      fetch(endpoint + '?limit=60', { cache: 'no-store' })
        .then(response => {
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        })
        .then((payload: DiaryListPayload | null) => {
          if (request !== diaryRequest) return
          if (!payload || payload.ok !== true) throw new Error('list-failed')
          renderDiaryDates(payload)
        }).catch(() => {
          if (request !== diaryRequest) return
          if (diaryDates) clearNode(diaryDates)
          if (diaryTitle) diaryTitle.textContent = tr('companion.menu.diary.title')
          if (diaryBody) diaryBody.textContent = ''
          diaryMessage(tr('companion.section.diary.loadListFailed'), true)
        })
    }

    $('diary-refresh')?.addEventListener('click', renderDiary)
    renderDiary()
  }

  function mountSocial() {
    // Host 自动将外部社交消息投递到当前大肥鱼主会话；面板展示状态并提供失败重试。
    // 不创建或绑定独立社交会话，面板不提供直接发信按钮。
    const activeLocale = typeof locale === 'string' && locale ? locale : 'zh-CN'
    const socialMessages: Readonly<Record<string, string>> = typeof sectionMessages === 'object' && sectionMessages ? sectionMessages : {}
    const socialTr = (key: string, params?: Readonly<Record<string, unknown>>): string => {
      const raw = Object.hasOwn(socialMessages, key) ? socialMessages[key] : key
      if (!params || raw.indexOf('{') === -1) return raw
      return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
        if (!Object.hasOwn(params, name)) return match
        const value = params[name]
        return value != null ? String(value) : match
      })
    }
    const $button = (id: string): HTMLButtonElement | null => $(id) as HTMLButtonElement | null
    const $input = (id: string): HTMLInputElement | null => $(id) as HTMLInputElement | null
    const $select = (id: string): HTMLSelectElement | null => $(id) as HTMLSelectElement | null
    const makeEl = (tag: string, className?: string, text?: string): HTMLElement => {
      const node = document.createElement(tag)
      if (className) node.className = className
      if (text !== undefined) node.textContent = text
      return node
    }
    const labelOf = (table: Readonly<Record<string, string>>, key: string | undefined): string | undefined =>
      key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined
    const focusNode = (node: Element | null): void => {
      if (node && 'focus' in node && typeof node.focus === 'function') {
        try { node.focus() } catch { /* best effort */ }
      }
    }
    const socialRefresh = $button('social-refresh')
    const socialNew = $button('social-new')
    const socialDelete = $button('social-delete')
    const socialSave = $button('social-save')
    const socialSummary = $('social-summary')
    const socialStatusBox = $('social-status')
    const socialNotices = $('social-notices')
    const socialUnreadCount = $('social-unread-count')
    const socialList = $('social-list')
    const socialFormTitle = $('social-form-title')
    const socialCatalog = $('social-catalog')
    const socialDetail = $('social-detail')
    const socialDetailTitle = $('social-detail-title')
    const socialDetailDescription = $('social-detail-description')
    const socialForm = $('social-form')
    const socialFormError = $('social-form-error')
    const socialBack = $button('social-back')
    const socialCancel = $button('social-cancel')
    let socialScreen: 'catalog' | 'detail' | 'form' = 'catalog'
    let socialPlatform = 'dingtalk'
    let socialLoading = false
    const SOCIAL_PLATFORMS: readonly SocialPlatformMeta[] = [
      { id: 'dingtalk', name: socialTr('companion.section.social.platform.dingtalk'), mark: socialTr('companion.section.social.platform.dingtalkMark'), description: socialTr('companion.section.social.platform.dingtalkDesc'), available: true },
      { id: 'discord', name: 'Discord', mark: 'D', description: socialTr('companion.section.social.platform.discordDesc'), available: true },
    ]
    const socialFields = {
      id: $input('social-id'),
      platform: $select('social-platform'),
      provider: $select('social-provider'),
      endpoint: $input('social-endpoint'),
      tokenEnv: $input('social-token-env'),
      clientId: $input('social-client-id'),
      clientSecret: $input('social-client-secret'),
      robotCode: $input('social-robot-code'),
    }
    let socialPayload: SocialPayload | null = null
    let socialEditing: number | null = null
    let socialRequest = 0
    let socialBusy = false
    const socialPairCodes: Record<string, SocialPairCode | undefined> = Object.create(null) // Local display only; never persisted or sent to the model.
    let socialRefreshTimer: ReturnType<typeof setInterval> | null = null

    function socialPlatformInfo(): SocialPlatformMeta {
      return SOCIAL_PLATFORMS.find(item => item.id === socialPlatform) || SOCIAL_PLATFORMS[0]
    }

    // Merge saved configuration with live status in O(S + L) so disabled/offline connections remain visible.
    function socialConnections(platform: string): SocialConnectionRow[] {
      const live = socialPayload?.connections || []
      const saved = socialPayload?.config?.connections || []
      const liveById = new Map<string, SocialConnectionLive>()
      for (const row of live) if (!liveById.has(row.connectionId)) liveById.set(row.connectionId, row)
      const rows: SocialConnectionRow[] = []
      const seenIds = new Set<string>()
      for (const item of saved) {
        seenIds.add(item.id)
        const merged: SocialConnectionRow = Object.assign(
          {},
          item,
          { connectionId: item.id, status: item.enabled === false ? 'disabled' : 'disconnected' },
          liveById.get(item.id) || {},
        )
        if (merged.platform === platform) rows.push(merged)
      }
      for (const item of live) {
        if (seenIds.has(item.connectionId)) continue
        seenIds.add(item.connectionId)
        if (item.platform === platform) rows.push(item)
      }
      return rows
    }

    function socialClearSecret(): void {
      if (socialFields.clientSecret) socialFields.clientSecret.value = ''
    }

    function socialNavigate(screen: 'catalog' | 'detail' | 'form'): void {
      if (screen !== 'form') socialClearSecret()
      socialScreen = screen
      renderSocialView()
      const target = screen === 'form' ? socialFields.id : screen === 'detail' ? socialDetailTitle : socialCatalog?.querySelector('button') || null
      if (target) focusNode(target)
    }

    function renderSocialCatalog(): void {
      if (!socialCatalog) return
      clearNode(socialCatalog)
      for (const platform of SOCIAL_PLATFORMS) {
        const rows = socialConnections(platform.id)
        if (platform.id === 'discord' && !rows.length) continue
        let online = 0
        let warning = false
        let starting = false
        for (const row of rows) {
          if (row.status === 'connected') online += 1
          else if (row.status === 'error' || row.status === 'identity_changed') warning = true
          else if (row.status === 'starting') starting = true
        }
        const label = !platform.available ? socialTr('companion.section.social.catalogUnavailable') : socialLoading ? socialTr('companion.section.social.catalogLoading') : !socialPayload || socialPayload.configError ? socialTr('companion.section.social.catalogStateUnavailable') : !rows.length ? socialTr('companion.section.social.catalogUnconfigured') : warning ? socialTr('companion.section.social.catalogWarning') : starting ? socialTr('companion.section.social.catalogStarting') : online === rows.length ? socialTr('companion.section.social.catalogConnected') : online ? socialTr('companion.section.social.catalogPartial') : socialTr('companion.section.social.catalogDisconnected')
        const card = document.createElement('button')
        card.type = 'button'
        card.className = 'cf-social-card'
        const top = makeEl('span', 'cf-social-card-top')
        const mark = makeEl('span', 'cf-social-mark', platform.mark)
        mark.setAttribute('aria-hidden', 'true')
        top.appendChild(mark)
        top.appendChild(makeEl('span', 'cf-social-chip ' + (warning ? 'bad' : online && !socialLoading ? 'ok' : ''), label))
        card.appendChild(top)
        card.appendChild(makeEl('strong', undefined, platform.name))
        card.appendChild(makeEl('span', 'cf-social-card-description', platform.description))
        const summary = socialPayload && !socialLoading ? socialTr('companion.section.social.catalogStats', { total: rows.length, online }) : socialTr('companion.section.social.catalogWaiting')
        card.appendChild(makeEl('span', 'cf-social-card-footer', socialTr('companion.section.social.catalogFooter', { summary })))
        card.addEventListener('click', () => { socialPlatform = platform.id; socialNavigate('detail') })
        socialCatalog.appendChild(card)
      }
    }

    function socialStopRefresh(): void {
      if (socialRefreshTimer !== null) clearInterval(socialRefreshTimer)
      socialRefreshTimer = null
    }

    function socialPageVisible(): boolean {
      return !document.hidden
    }

    function socialStartRefresh(): void {
      socialStopRefresh()
      if (!socialPageVisible()) return
      socialRefreshTimer = setInterval(() => {
        if (!socialPageVisible()) { socialStopRefresh(); return }
        if (!socialBusy && !socialLoading) loadSocial()
      }, 3000)
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) socialStopRefresh()
      else socialStartRefresh()
    })

    const SOCIAL_STATUS_LABELS: Readonly<Record<string, string>> = {
      connected: socialTr('companion.section.social.status.connected'),
      starting: socialTr('companion.section.social.status.starting'),
      disconnected: socialTr('companion.section.social.status.disconnected'),
      error: socialTr('companion.section.social.status.error'),
      identity_changed: socialTr('companion.section.social.status.identityChanged'),
    }
    const INBOUND_REASON_LABELS: Readonly<Record<string, string>> = {
      'identity-mismatch': socialTr('companion.section.social.inbound.identityMismatch'),
      'non-text': socialTr('companion.section.social.inbound.nonText'),
      'unsupported-conversation': socialTr('companion.section.social.inbound.unsupportedConversation'),
      'group-not-at': socialTr('companion.section.social.inbound.groupNotAt'),
      'self-message': socialTr('companion.section.social.inbound.selfMessage'),
    }
    const REPLY_STATUS_LABELS: Readonly<Record<string, string>> = {
      waiting: socialTr('companion.section.social.reply.waiting'),
      pending: socialTr('companion.section.social.reply.pending'),
      sending: socialTr('companion.section.social.reply.sending'),
      sent: socialTr('companion.section.social.reply.sent'),
      failed: socialTr('companion.section.social.reply.failed'),
      unknown: socialTr('companion.section.social.reply.unknown'),
      canceled: socialTr('companion.section.social.reply.canceled'),
    }
    const HEALTH_LABELS: Readonly<Record<string, string>> = {
      healthy: socialTr('companion.section.social.health.healthy'),
      'awaiting-pong': socialTr('companion.section.social.health.awaitingPong'),
      unverified: socialTr('companion.section.social.health.unverified'),
      disconnected: socialTr('companion.section.social.health.disconnected'),
      unmonitored: socialTr('companion.section.social.health.unmonitored'),
    }
    const SOCIAL_ERROR_LABELS: Readonly<Record<string, string>> = {
      SOCIAL_CONFIG_RECOVERY_REQUIRED: socialTr('companion.section.social.err.SOCIAL_CONFIG_RECOVERY_REQUIRED'),
      SOCIAL_HOST_CAPABILITY_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_HOST_CAPABILITY_UNAVAILABLE'),
      SOCIAL_TARGET_UNBOUND: socialTr('companion.section.social.err.SOCIAL_TARGET_UNBOUND'),
      SOCIAL_NO_MAIN_SESSION: socialTr('companion.section.social.err.SOCIAL_NO_MAIN_SESSION'),
      SOCIAL_MAIN_SESSION_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_NO_MAIN_SESSION'),
      SOCIAL_MAIN_SESSION_CHANGED: socialTr('companion.section.social.err.SOCIAL_MAIN_SESSION_CHANGED'),
      SOCIAL_DELIVERY_UNCERTAIN: socialTr('companion.section.social.err.SOCIAL_DELIVERY_UNCERTAIN'),
      SOCIAL_DELIVERY_CAPACITY: socialTr('companion.section.social.err.SOCIAL_DELIVERY_CAPACITY'),
      SOCIAL_MAIN_SESSION_INVALID: socialTr('companion.section.social.err.SOCIAL_MAIN_SESSION_INVALID'),
      SOCIAL_AGENT_BUSY: socialTr('companion.section.social.err.SOCIAL_AGENT_BUSY'),
      SOCIAL_BRIDGE_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_BRIDGE_UNAVAILABLE'),
      SOCIAL_BRIDGE_CLOSED: socialTr('companion.section.social.err.SOCIAL_BRIDGE_CLOSED'),
      SOCIAL_MODEL_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_MODEL_UNAVAILABLE'),
      SOCIAL_READ_ONLY_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_READ_ONLY_UNAVAILABLE'),
      SOCIAL_PERSISTENCE_UNVERIFIED: socialTr('companion.section.social.err.SOCIAL_PERSISTENCE_UNVERIFIED'),
      SOCIAL_SCOPE_STALE: socialTr('companion.section.social.err.SOCIAL_SCOPE_STALE'),
      SOCIAL_NOT_CONNECTED: socialTr('companion.section.social.err.SOCIAL_NOT_CONNECTED'),
      SOCIAL_INVALID_CONFIG: socialTr('companion.section.social.err.SOCIAL_INVALID_CONFIG'),
      SOCIAL_INVALID_CONNECTION: socialTr('companion.section.social.err.SOCIAL_INVALID_CONNECTION'),
      SOCIAL_INVALID_ENDPOINT: socialTr('companion.section.social.err.SOCIAL_INVALID_ENDPOINT'),
      SOCIAL_INSECURE_ENDPOINT: socialTr('companion.section.social.err.SOCIAL_INSECURE_ENDPOINT'),
      SOCIAL_TOKEN_REQUIRED: socialTr('companion.section.social.err.SOCIAL_TOKEN_REQUIRED'),
      SOCIAL_DINGTALK_INVALID_CLIENT_ID: socialTr('companion.section.social.err.SOCIAL_DINGTALK_INVALID_CLIENT_ID'),
      SOCIAL_DINGTALK_INVALID_ROBOT_CODE: socialTr('companion.section.social.err.SOCIAL_DINGTALK_INVALID_ROBOT_CODE'),
      SOCIAL_DINGTALK_SECRET_MISSING: socialTr('companion.section.social.err.SOCIAL_DINGTALK_SECRET_MISSING'),
      SOCIAL_DINGTALK_SECRET_INVALID: socialTr('companion.section.social.err.SOCIAL_DINGTALK_SECRET_INVALID'),
      SOCIAL_CREDENTIAL_MISSING: socialTr('companion.section.social.err.SOCIAL_CREDENTIAL_MISSING'),
      SOCIAL_EVENT_IDENTITY_MISMATCH: socialTr('companion.section.social.err.SOCIAL_EVENT_IDENTITY_MISMATCH'),
      SOCIAL_EVENT_REJECTED: socialTr('companion.section.social.err.SOCIAL_EVENT_REJECTED'),
      SOCIAL_CONNECT_FAILED: socialTr('companion.section.social.err.SOCIAL_CONNECT_FAILED'),
      SOCIAL_HEARTBEAT_TIMEOUT: socialTr('companion.section.social.err.SOCIAL_HEARTBEAT_TIMEOUT'),
      SOCIAL_PONG_TIMEOUT: socialTr('companion.section.social.err.SOCIAL_PONG_TIMEOUT'),
      SOCIAL_PING_FAILED: socialTr('companion.section.social.err.SOCIAL_PING_FAILED'),
      SOCIAL_HEARTBEAT_UNSUPPORTED: socialTr('companion.section.social.err.SOCIAL_HEARTBEAT_UNSUPPORTED'),
      SOCIAL_HANDSHAKE_TIMEOUT: socialTr('companion.section.social.err.SOCIAL_HANDSHAKE_TIMEOUT'),
      SOCIAL_SOCKET_ERROR: socialTr('companion.section.social.err.SOCIAL_SOCKET_ERROR'),
      SOCIAL_CONNECTION_LOST: socialTr('companion.section.social.err.SOCIAL_CONNECTION_LOST'),
      SOCIAL_INVALID_TEXT: socialTr('companion.section.social.err.SOCIAL_INVALID_TEXT'),
      SOCIAL_UNSUPPORTED_TARGET: socialTr('companion.section.social.err.SOCIAL_UNSUPPORTED_TARGET'),
      SOCIAL_REPLY_UNSUPPORTED: socialTr('companion.section.social.err.SOCIAL_REPLY_UNSUPPORTED'),
      SOCIAL_WEBHOOK_EXPIRED: socialTr('companion.section.social.err.SOCIAL_WEBHOOK_EXPIRED'),
      SOCIAL_DINGTALK_ROUTES_LOAD_FAILED: socialTr('companion.section.social.err.SOCIAL_DINGTALK_ROUTES_LOAD_FAILED'),
      SOCIAL_DINGTALK_ROUTES_WRITE_FAILED: socialTr('companion.section.social.err.SOCIAL_DINGTALK_ROUTES_WRITE_FAILED'),
      SOCIAL_NO_OWNER_CHAT: socialTr('companion.section.social.err.SOCIAL_NO_OWNER_CHAT'),
      SOCIAL_OWNER_CHANGED: socialTr('companion.section.social.err.SOCIAL_OWNER_CHANGED'),
      SOCIAL_PEER_SESSION_INVALID: socialTr('companion.section.social.err.SOCIAL_PEER_SESSION_INVALID'),
      SOCIAL_PAIRING_UNAVAILABLE: socialTr('companion.section.social.err.SOCIAL_PAIRING_UNAVAILABLE'),
      SOCIAL_PEER_STORAGE_UNCERTAIN: socialTr('companion.section.social.err.SOCIAL_PEER_STORAGE_UNCERTAIN'),
      SOCIAL_REPLY_MIXED_TURN: socialTr('companion.section.social.err.SOCIAL_REPLY_MIXED_TURN'),
      SOCIAL_REPLY_TURN_INTERRUPTED: socialTr('companion.section.social.err.SOCIAL_REPLY_TURN_INTERRUPTED'),
      SOCIAL_REPLY_FINAL_MISSING: socialTr('companion.section.social.err.SOCIAL_REPLY_FINAL_MISSING'),
      SOCIAL_REPLY_EMPTY: socialTr('companion.section.social.err.SOCIAL_REPLY_EMPTY'),
      SOCIAL_REPLY_TOO_LARGE: socialTr('companion.section.social.err.SOCIAL_REPLY_TOO_LARGE'),
      SOCIAL_REPLY_EVIDENCE_MISSING: socialTr('companion.section.social.err.SOCIAL_REPLY_EVIDENCE_MISSING'),
      SOCIAL_REPLY_EVIDENCE_MISMATCH: socialTr('companion.section.social.err.SOCIAL_REPLY_EVIDENCE_MISMATCH'),
      SOCIAL_REPLY_STORAGE_UNCERTAIN: socialTr('companion.section.social.err.SOCIAL_REPLY_STORAGE_UNCERTAIN'),
      SOCIAL_REPLY_CAPACITY: socialTr('companion.section.social.err.SOCIAL_REPLY_CAPACITY'),
      SOCIAL_SEND_FAILED: socialTr('companion.section.social.err.SOCIAL_SEND_FAILED'),
      SOCIAL_SEND_UNKNOWN: socialTr('companion.section.social.err.SOCIAL_SEND_UNKNOWN'),
      SOCIAL_UNSUPPORTED_PROVIDER: socialTr('companion.section.social.err.SOCIAL_UNSUPPORTED_PROVIDER'),
      SOCIAL_PLATFORM_MISMATCH: socialTr('companion.section.social.err.SOCIAL_PLATFORM_MISMATCH'),
      SOCIAL_CONFIRMATION_STALE: socialTr('companion.section.social.err.SOCIAL_CONFIRMATION_STALE'),
      SOCIAL_RATE_LIMITED: socialTr('companion.section.social.err.SOCIAL_RATE_LIMITED'),
      SOCIAL_BACKPRESSURE: socialTr('companion.section.social.err.SOCIAL_BACKPRESSURE'),
    }

    function socialErrorMessage(error: unknown): string {
      const code = error && typeof error === 'object' && 'message' in error && error.message ? String(error.message) : ''
      if (code === 'social-unavailable') return socialTr('companion.section.social.unavailable')
      return labelOf(SOCIAL_ERROR_LABELS, code) || code || socialTr('companion.chat.unknownError')
    }

    function socialApi(method: string, body?: Record<string, unknown>): Promise<SocialPayload> {
      if (!endpoint || typeof fetch !== 'function') return Promise.reject(new Error('social-unavailable'))
      const options: RequestInit = {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        cache: 'no-store',
      }
      if (body) options.body = JSON.stringify(body)
      return fetch(endpoint, options).then(response =>
        response.json().catch(() => null).then((payload: SocialPayload | null) => {
          if (!response.ok || !payload || payload.ok !== true) {
            throw new Error(payload && typeof payload.error === 'string' ? payload.error : 'HTTP ' + response.status)
          }
          return payload
        }),
      )
    }

    function socialConversationLabel(ref: SocialConversationRef | undefined): string {
      if (!ref) return socialTr('companion.section.social.convUnknown')
      const kind = ref.type === 'direct' ? socialTr('companion.section.social.convDirect') : ref.type === 'group' ? socialTr('companion.section.social.convGroup') : socialTr('companion.section.social.convChannel')
      const id = ref.type === 'channel' ? String(ref.guildId || '') + '/' + String(ref.id || '') : String(ref.id || '')
      return kind + ' · ' + id
    }

    function socialResetForm(): void {
      socialEditing = -1
      if (socialFormTitle) socialFormTitle.textContent = socialTr('companion.section.social.newConnection')
      if (socialFields.id) socialFields.id.value = ''
      if (socialFields.platform) socialFields.platform.value = socialPlatform
      if (socialFields.provider) socialFields.provider.value = socialPlatform === 'dingtalk' ? 'dingtalk-stream' : 'onebots-discord'
      if (socialFields.endpoint) socialFields.endpoint.value = ''
      if (socialFields.tokenEnv) socialFields.tokenEnv.value = ''
      if (socialFields.clientId) socialFields.clientId.value = ''
      if (socialFields.clientSecret) socialFields.clientSecret.value = ''
      if (socialFields.robotCode) socialFields.robotCode.value = ''
      if (socialFormError) socialFormError.hidden = true
      socialNavigate('form')
    }

    function socialSelect(index: number): void {
      const connections = Array.isArray(socialPayload?.config?.connections) ? socialPayload.config.connections : []
      const connection = index >= 0 && index < connections.length ? connections[index] : null
      if (!connection) { socialResetForm(); return }
      socialEditing = index
      socialPlatform = connection.platform
      if (socialFormTitle) socialFormTitle.textContent = socialTr('companion.section.social.editConnectionTitle', { id: connection.id })
      if (socialFields.id) socialFields.id.value = connection.id
      if (socialFields.platform) socialFields.platform.value = connection.platform
      if (socialFields.provider) socialFields.provider.value = connection.provider
      if (socialFields.endpoint) socialFields.endpoint.value = connection.endpoint || ''
      if (socialFields.tokenEnv) socialFields.tokenEnv.value = connection.tokenEnv || ''
      if (socialFields.clientId) socialFields.clientId.value = connection.clientId || ''
      socialClearSecret()
      if (socialFields.robotCode) socialFields.robotCode.value = connection.robotCode || ''
      if (socialFormError) socialFormError.hidden = true
      socialNavigate('form')
    }

    function socialReadForm(): SocialConnectionConfig {
      const id = String(socialFields.id?.value || '').trim()
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error(socialTr('companion.section.social.errInvalidId'))
      const platform = socialFields.platform ? socialFields.platform.value : 'dingtalk'
      if (platform === 'dingtalk') {
        const clientId = String(socialFields.clientId?.value || '').trim()
        const clientSecret = String(socialFields.clientSecret?.value || '')
        const robotCode = String(socialFields.robotCode?.value || '').trim()
        if (!clientId || clientId.length > 256) throw new Error(socialTr('companion.section.social.errInvalidClientId'))
        if (!robotCode || robotCode.length > 256) throw new Error(socialTr('companion.section.social.errInvalidRobotCode'))
        const saved = socialPayload?.config?.connections || []
        const previous = typeof socialEditing === 'number' && socialEditing >= 0 ? saved[socialEditing] : null
        const canKeepSecret = previous && previous.platform === 'dingtalk' && previous.clientSecretSet === true && previous.id === id && previous.clientId === clientId && previous.robotCode === robotCode
        if (!clientSecret && !canKeepSecret) throw new Error(socialTr('companion.section.social.errSecretRequired'))
        if (clientSecret.length > 8192 || (clientSecret && !clientSecret.trim())) throw new Error(socialTr('companion.section.social.errSecretInvalid'))
        const dingtalk: SocialConnectionConfig = { id, platform: 'dingtalk', provider: 'dingtalk-stream', clientId, robotCode }
        if (clientSecret) dingtalk.clientSecret = clientSecret
        else dingtalk.clientSecretSet = true
        return dingtalk
      }
      if (platform !== 'discord') throw new Error(socialTr('companion.section.social.errInvalidPlatform'))
      const ep = String(socialFields.endpoint?.value || '').trim()
      if (!ep) throw new Error(socialTr('companion.section.social.errEndpointRequired'))
      if (ep.length > 2048) throw new Error(socialTr('companion.section.social.errEndpointTooLong'))
      const connection: SocialConnectionConfig = {
        id, platform, provider: socialFields.provider ? socialFields.provider.value : 'onebots-discord', endpoint: ep,
      }
      const tokenEnv = String(socialFields.tokenEnv?.value || '').trim()
      if (tokenEnv) connection.tokenEnv = tokenEnv
      return connection
    }

    function socialSubmit(body: Record<string, unknown>, okText: string): void {
      if (socialBusy) return
      socialBusy = true
      renderSocialView()
      socialApi('POST', body).then(() => {
        socialBusy = false
        if (body.action === 'configure') {
          socialClearSecret()
          if (socialFields.platform) socialPlatform = socialFields.platform.value
          socialScreen = 'detail'
          socialEditing = null
        }
        toast(okText)
        loadSocial()
      }).catch((error: unknown) => {
        socialBusy = false
        if (socialFormError && socialScreen === 'form') {
          socialFormError.textContent = socialTr('companion.section.social.saveFailed', { error: socialErrorMessage(error) })
          socialFormError.hidden = false
        }
        toast(socialTr('companion.section.social.actionFailed', { error: socialErrorMessage(error) }))
        renderSocialView()
      })
    }

    function socialSaveConfig(): void {
      if (!socialPayload) { toast(socialTr('companion.section.social.statusNotLoaded')); return }
      if (socialPayload.configError || !socialPayload.config) { toast(socialTr('companion.section.social.configReadBlocked')); return }
      let connection: SocialConnectionConfig
      try {
        connection = socialReadForm()
      } catch (error: unknown) {
        const message = (error instanceof Error && error.message) || socialTr('companion.section.social.incompleteConfig')
        if (socialFormError) { socialFormError.textContent = message; socialFormError.hidden = false }
        toast(message)
        return
      }
      // 只编辑成功读取的配置，读取失败不能按空配置覆盖。
      const cfg: { version: number; connections: SocialConnectionConfig[] } = JSON.parse(JSON.stringify(socialPayload.config))
      cfg.version = 1
      const connections = Array.isArray(cfg.connections) ? cfg.connections.slice() : []
      for (let i = 0; i < connections.length; i += 1) {
        if (i !== socialEditing && connections[i]?.id === connection.id) {
          toast(socialTr('companion.section.social.duplicateId'))
          return
        }
      }
      if (typeof socialEditing === 'number' && socialEditing >= 0 && socialEditing < connections.length) {
        connections[socialEditing] = connection
      } else {
        if (connections.length >= 16) { toast(socialTr('companion.section.social.maxConnections')); return }
        connections.push(connection)
      }
      cfg.connections = connections
      socialSubmit({ action: 'configure', config: cfg }, socialTr('companion.section.social.configSaved'))
    }

    function socialDeleteConnection(): void {
      const sourceConfig = socialPayload?.config
      if (!sourceConfig) return
      if (typeof socialEditing !== 'number' || socialEditing < 0) { toast(socialTr('companion.section.social.selectFirst')); return }
      const connection = (sourceConfig.connections || [])[socialEditing]
      if (!connection) return
      ask(socialTr('companion.section.social.confirmDelete', { id: connection.id })).then(ok => {
        if (!ok) return
        const cfg: { version: number; connections: SocialConnectionConfig[] } = JSON.parse(JSON.stringify(sourceConfig))
        cfg.version = 1
        cfg.connections = (cfg.connections || []).filter(item => !item || item.id !== connection.id)
        socialBusy = true
        socialApi('POST', { action: 'configure', config: cfg }).then(() => {
          socialBusy = false
          toast(socialTr('companion.section.social.deleted'))
          socialClearSecret()
          socialEditing = null
          socialScreen = 'detail'
          loadSocial()
        }).catch((error: unknown) => {
          socialBusy = false
          toast(socialTr('companion.section.social.deleteFailed', { error: socialErrorMessage(error) }))
        })
      })
    }

    function socialView(connectionId: string, conversation: SocialConversationRef | undefined): void {
      if (socialBusy) return
      socialBusy = true
      renderSocialView()
      socialApi('POST', { action: 'view', connectionId, conversation }).then(payload => {
        socialBusy = false
        const status = payload?.result?.status
        if (status === 'viewed') toast(socialTr('companion.section.social.viewViewed'))
        else if (status === 'empty') toast(socialTr('companion.section.social.viewEmpty'))
        else if (status === 'busy') toast(socialTr('companion.section.social.err.SOCIAL_AGENT_BUSY'))
        else if (status === 'pending') toast(socialTr('companion.section.social.viewPending'))
        else toast(socialTr('companion.section.social.viewUpdated'))
        loadSocial()
      }).catch((error: unknown) => {
        socialBusy = false
        toast(socialTr('companion.section.social.viewFailed', { error: socialErrorMessage(error) }))
        loadSocial()
      })
    }

    function socialConfirmIdentity(connectionId: string): void {
      const records = Array.isArray(socialPayload?.identities) ? socialPayload.identities : []
      let pending: { displayName?: string; protocolUserId?: string } | null = null
      for (const row of records) {
        if (row?.identity?.connectionId === connectionId) pending = row.pending || null
      }
      if (!pending) { toast(socialTr('companion.section.social.noPendingIdentity')); return }
      const pendingUser = pending
      ask(socialTr('companion.section.social.confirmIdentity', { user: pendingUser.displayName || pendingUser.protocolUserId })).then(ok => {
        if (!ok) return
        socialSubmit({ action: 'confirm_identity', connectionId, expectedProtocolUserId: pendingUser.protocolUserId }, socialTr('companion.section.social.identityConfirmed'))
      })
    }

    function socialStatusRow(label: string, value: string, warning?: boolean): HTMLElement {
      const row = document.createElement('div')
      row.appendChild(makeEl('span', undefined, socialTr('companion.section.social.statusColon', { label })))
      row.appendChild(makeEl('b', warning ? 'warn' : undefined, value))
      return row
    }

    function renderSocialStatus(): void {
      if (!socialStatusBox) return
      clearNode(socialStatusBox)
      if (!socialPayload) return
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowConfigured'), socialTr('companion.section.social.countItems', { count: socialConnections(socialPlatform).length })))
      const bridge = socialPayload.bridge || {}
      let callback = 0, accepted = 0, duplicate = 0, ignored = 0, rejected = 0
      const reasonCounts = new Map<string, number>()
      const connections = Array.isArray(socialPayload.connections) ? socialPayload.connections : []
      let ownerAvailable = false
      for (const conn of connections) {
        if (conn?.owner?.available === true) ownerAvailable = true
        const stats = conn?.inbound
        if (!stats) continue
        callback += Number(stats.callback) || 0
        accepted += Number(stats.accepted) || 0
        duplicate += Number(stats.duplicate) || 0
        ignored += Number(stats.ignored) || 0
        rejected += Number(stats.rejected) || 0
        const reasons = stats.reasons
        if (reasons) {
          for (const key of Object.keys(reasons)) {
            reasonCounts.set(key, (reasonCounts.get(key) || 0) + (Number(reasons[key]) || 0))
          }
        }
      }
      if (callback || ignored || rejected) {
        const skippedParts: string[] = []
        reasonCounts.forEach((count, key) => {
          skippedParts.push((labelOf(INBOUND_REASON_LABELS, key) || key) + ' ' + count)
        })
        const skipped = skippedParts.join(socialTr('composer.listSeparator'))
        const stats = socialTr('companion.section.social.inboundStats', { callback, accepted, duplicate, ignored, rejected })
        socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowInbound'), stats + (skipped ? socialTr('companion.section.social.inboundSkipped', { reasons: skipped }) : ''), rejected > 0))
      } else {
        socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowInbound'), socialTr('companion.section.social.inboundEmpty')))
      }
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowProactive'), ownerAvailable ? socialTr('companion.section.social.proactiveBound') : socialTr('companion.section.social.proactiveUnbound'), !ownerAvailable))
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowDelivery'), socialTr('companion.section.social.deliveryValue')))
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowChatDisplay'), socialTr('companion.section.social.chatDisplayValue')))
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowReplyMode'), socialTr('companion.section.social.replyModeValue')))
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowMainSession'), bridge.targetSessionId || socialTr('companion.section.social.mainSessionMissing'), !bridge.targetSessionId))
      const reason = typeof bridge.reason === 'string' ? bridge.reason : typeof bridge.lastError === 'string' ? bridge.lastError : typeof bridge.error === 'string' ? bridge.error : ''
      const deliveryStatus = reason ? labelOf(SOCIAL_ERROR_LABELS, reason) || reason : bridge.available ? (bridge.pending ? socialTr('companion.section.social.deliveryPending') : socialTr('companion.section.social.deliveryReady')) : socialTr('companion.section.social.err.SOCIAL_NO_MAIN_SESSION')
      socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowDeliveryStatus'), deliveryStatus, Boolean(reason) || !bridge.available))
      const replies = Array.isArray(bridge.replies) ? bridge.replies : []
      const replyGroups = new Map<string, number>()
      let replyWarning = false
      for (const reply of replies.slice(-10)) {
        const baseLabel = reply ? labelOf(REPLY_STATUS_LABELS, reply.status) : undefined
        if (!reply || !baseLabel) continue
        const errLabel = labelOf(SOCIAL_ERROR_LABELS, reply.errorCode)
        const label = errLabel ? baseLabel + ' · ' + errLabel : baseLabel
        replyGroups.set(label, (replyGroups.get(label) || 0) + 1)
        if (reply.status === 'failed' || reply.status === 'unknown') replyWarning = true
      }
      if (replyGroups.size) {
        const parts: string[] = []
        replyGroups.forEach((count, label) => { parts.push(socialTr('companion.section.social.replyCount', { label, count })) })
        socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowRecentReplies'), parts.join(socialTr('companion.section.social.semicolonSep')), replyWarning))
      }
      if (socialPayload.configPath) socialStatusBox.appendChild(socialStatusRow(socialTr('companion.section.social.rowConfigFile'), socialPayload.configPath))
      if (socialPayload.configError) {
        socialStatusBox.appendChild(makeEl('div', 'cf-social-error', socialTr('companion.section.social.configErrorBanner', { error: labelOf(SOCIAL_ERROR_LABELS, socialPayload.configError) || socialPayload.configError })))
      }
    }

    function renderSocialNotices(): void {
      if (!socialNotices) return
      clearNode(socialNotices)
      const connectionIds = new Set(socialConnections(socialPlatform).map(row => row.connectionId))
      const notices = (Array.isArray(socialPayload?.notices) ? socialPayload.notices : []).filter(n => connectionIds.has(n.connectionId))
      if (socialUnreadCount) {
        let total = 0
        for (const notice of notices) total += Number(notice.unreadCount) || 0
        socialUnreadCount.textContent = String(total)
      }
      if (!notices.length) {
        socialNotices.appendChild(makeEl('div', 'cf-social-empty', socialTr('companion.section.social.noticesEmpty')))
        return
      }
      for (const notice of notices) {
        const row = makeEl('div', 'cf-social-row')
        const info = document.createElement('div')
        info.appendChild(makeEl('span', undefined, socialConversationLabel(notice.conversation)))
        if (notice.mentionsSelf) info.appendChild(makeEl('span', 'cf-social-chip ok', socialTr('companion.section.social.mentionsSelf')))
        if (notice.hasGap) info.appendChild(makeEl('span', 'cf-social-chip bad', socialTr('companion.section.social.hasGap')))
        info.appendChild(makeEl('small', undefined, socialTr('companion.section.social.noticePendingMeta', { count: notice.unreadCount, connectionId: notice.connectionId || '' })))
        row.appendChild(info)
        const actions = makeEl('div', 'cf-social-actions')
        const viewBtn = document.createElement('button')
        viewBtn.type = 'button'
        viewBtn.className = 'primary-mini'
        viewBtn.textContent = socialTr('companion.section.social.retryDelivery')
        viewBtn.disabled = socialBusy || socialLoading
        viewBtn.addEventListener('click', () => socialView(notice.connectionId, notice.conversation))
        actions.appendChild(viewBtn)
        row.appendChild(actions)
        socialNotices.appendChild(row)
      }
    }

    function renderSocialConnections(): void {
      if (!socialList) return
      clearNode(socialList)
      const connections = socialConnections(socialPlatform)
      const pendingIds = new Set<string>()
      const records = Array.isArray(socialPayload?.identities) ? socialPayload.identities : []
      for (const row of records) {
        if (row?.pending && row.identity) pendingIds.add(row.identity.connectionId)
      }
      if (!connections.length) {
        const info = socialPlatformInfo()
        const msg = !info.available ? socialTr('companion.section.social.listPlatformUnavailable') : socialLoading ? socialTr('companion.section.social.listLoading') : !socialPayload || socialPayload.configError ? socialTr('companion.section.social.listLoadFailed') : socialTr('companion.section.social.listEmpty', { name: info.name })
        socialList.appendChild(makeEl('div', 'cf-social-empty', msg))
        return
      }
      const configIndexById = new Map<string, number>()
      const configConnections = Array.isArray(socialPayload?.config?.connections) ? socialPayload.config.connections : []
      configConnections.forEach((item, idx) => {
        if (item && !configIndexById.has(item.id)) configIndexById.set(item.id, idx)
      })
      for (const connection of connections) {
        const row = makeEl('div', 'cf-social-row')
        const info = document.createElement('div')
        info.appendChild(makeEl('span', undefined, connection.connectionId + ' · ' + connection.platform + ' / ' + connection.provider))
        info.appendChild(makeEl('span', 'cf-social-chip ' + (connection.status === 'connected' ? 'ok' : connection.status === 'error' || connection.status === 'identity_changed' ? 'bad' : ''), labelOf(SOCIAL_STATUS_LABELS, connection.status) || connection.status || socialTr('companion.section.social.status.disabledFallback')))
        const identity = connection.identity
        const reason = labelOf(SOCIAL_ERROR_LABELS, connection.reason) || connection.reason
        info.appendChild(makeEl('small', undefined, (identity ? socialTr('companion.section.social.identityValue', { user: identity.displayName || identity.protocolUserId }) : socialTr('companion.section.social.identityUnverified')) + (reason ? ' · ' + reason : '')))
        if (connection.endpoint) info.appendChild(socialStatusRow(socialTr('companion.section.social.labelEndpoint'), connection.endpoint))
        if (connection.platform === 'dingtalk') {
          info.appendChild(socialStatusRow('Client ID', connection.clientId || socialTr('companion.section.social.unset')))
          info.appendChild(socialStatusRow('Client Secret', connection.clientSecretSet ? socialTr('companion.section.social.secretSaved') : socialTr('companion.section.social.secretMissing')))
          info.appendChild(socialStatusRow('Robot Code', connection.robotCode || socialTr('companion.section.social.unset')))
          info.appendChild(socialStatusRow(socialTr('companion.section.social.labelOwnerBind'), connection.owner?.bound ? socialTr('companion.section.social.ownerBound') : socialTr('companion.section.social.ownerUnbound')))
          const pairing = socialPairCodes[connection.connectionId]
          if (pairing && pairing.expiresAt > Date.now()) {
            const pairingCode = document.createElement('input')
            pairingCode.type = 'text'
            pairingCode.readOnly = true
            pairingCode.value = pairing.code
            pairingCode.setAttribute('aria-label', socialTr('companion.section.social.pairingAriaLabel'))
            pairingCode.addEventListener('click', function () { this.select() })
            info.appendChild(pairingCode)
            info.appendChild(socialStatusRow(socialTr('companion.section.social.labelPairingAction'), socialTr('companion.section.social.pairingActionValue')))
          }
          const transport = connection.connection
          if (transport) {
            info.appendChild(socialStatusRow(socialTr('companion.section.social.labelDiagnostics'), socialTr('companion.section.social.diagnosticsValue', { connects: transport.connects, reason: labelOf(SOCIAL_ERROR_LABELS, transport.lastReason) || transport.lastReason || socialTr('companion.plugins.depsNone') })))
            info.appendChild(socialStatusRow(socialTr('companion.section.social.labelHeartbeat'), (labelOf(HEALTH_LABELS, transport.health) || socialTr('companion.section.social.health.legacy')) + ' · ' + socialTr('companion.section.social.heartbeatStats', { pings: transport.pings || 0, pongs: transport.pongs || 0, timeouts: transport.pongTimeouts || 0 }), transport.health === 'disconnected' || transport.health === 'unmonitored'))
            if (transport.lastPongAt) info.appendChild(socialStatusRow(socialTr('companion.section.social.labelLastPong'), socialTr('companion.section.social.lastPongValue', { time: new Date(transport.lastPongAt).toLocaleTimeString(activeLocale), rtt: transport.lastPongRttMs })))
          }
        } else {
          info.appendChild(socialStatusRow(socialTr('companion.section.social.labelTokenRef'), connection.tokenEnv || socialTr('companion.section.social.unset')))
        }
        row.appendChild(info)
        const actions = makeEl('div', 'cf-social-actions')
        if (connection.platform === 'dingtalk') {
          const pair = document.createElement('button')
          pair.type = 'button'
          pair.textContent = connection.owner?.bound ? socialTr('companion.section.social.generateRebindCode') : socialTr('companion.section.social.generateBindCode')
          pair.disabled = socialBusy || socialLoading || connection.status !== 'connected'
          pair.addEventListener('click', () => {
            if (socialBusy) return
            socialBusy = true
            renderSocialView()
            socialApi('POST', { action: 'pair_owner', connectionId: connection.connectionId }).then(payload => {
              if (payload.result && typeof payload.result.code === 'string' && typeof payload.result.expiresAt === 'number') {
                socialPairCodes[connection.connectionId] = { code: payload.result.code, expiresAt: payload.result.expiresAt }
              }
              toast(socialTr('companion.section.social.pairCodeGenerated'))
            }).catch((error: unknown) => {
              toast((error instanceof Error && error.message) || socialTr('companion.section.social.pairCodeFailed'))
            }).finally(() => { socialBusy = false; renderSocialView() })
          })
          actions.appendChild(pair)
        }
        if (pendingIds.has(connection.connectionId)) {
          const confirmBtn = document.createElement('button')
          confirmBtn.type = 'button'
          confirmBtn.textContent = socialTr('companion.section.social.confirmNewAccount')
          confirmBtn.addEventListener('click', () => socialConfirmIdentity(connection.connectionId))
          actions.appendChild(confirmBtn)
        }
        const edit = document.createElement('button')
        edit.type = 'button'
        edit.textContent = socialTr('scheduledTasks.actionEdit')
        edit.addEventListener('click', () => {
          const idx = configIndexById.get(connection.connectionId)
          if (idx !== undefined) { socialSelect(idx); return }
          toast(socialTr('companion.section.social.connectionNotInConfig'))
        })
        actions.appendChild(edit)
        row.appendChild(actions)
        socialList.appendChild(row)
      }
    }

    function renderSocialView(): void {
      if (socialScreen !== 'form') socialClearSecret()
      const platform = socialPlatformInfo()
      if (socialCatalog) socialCatalog.hidden = socialScreen !== 'catalog'
      if (socialDetail) socialDetail.hidden = socialScreen !== 'detail'
      if (socialForm) socialForm.hidden = socialScreen !== 'form'
      if (socialDetailTitle) socialDetailTitle.textContent = socialTr('companion.section.social.detailTitle', { name: platform.name })
      if (socialDetailDescription) socialDetailDescription.textContent = platform.description
      const unavailable = socialBusy || socialLoading || !socialPayload || !socialPayload.config || Boolean(socialPayload.configError)
      if (socialNew) { socialNew.hidden = !platform.available; socialNew.disabled = unavailable }
      if (socialSave) { socialSave.disabled = unavailable; socialSave.textContent = socialBusy ? socialTr('spellbook.insp.saving') : socialTr('models.save') }
      if (socialDelete) { socialDelete.hidden = !(typeof socialEditing === 'number' && socialEditing >= 0); socialDelete.disabled = unavailable }
      if (socialBack) socialBack.disabled = socialBusy
      if (socialCancel) socialCancel.disabled = socialBusy
      if (socialRefresh) socialRefresh.disabled = socialBusy || socialLoading
      if (socialFields.platform) socialFields.platform.disabled = true
      const isDingtalk = socialPlatform === 'dingtalk'
      const onebotToken = $('social-onebot-token-field')
      const onebotEndpoint = $('social-onebot-endpoint-field')
      const dingtalkFields = $('social-dingtalk-fields')
      if (onebotToken) onebotToken.hidden = isDingtalk
      if (onebotEndpoint) onebotEndpoint.hidden = isDingtalk
      if (dingtalkFields) dingtalkFields.hidden = !isDingtalk
      if (socialFields.endpoint) socialFields.endpoint.disabled = isDingtalk
      if (socialFields.tokenEnv) socialFields.tokenEnv.disabled = isDingtalk
      if (socialFields.clientId) socialFields.clientId.disabled = !isDingtalk
      if (socialFields.clientSecret) socialFields.clientSecret.disabled = !isDingtalk
      if (socialFields.robotCode) socialFields.robotCode.disabled = !isDingtalk
      if (socialFields.provider) {
        const expected = isDingtalk ? 'dingtalk-stream' : 'onebots-discord'
        Array.prototype.forEach.call(socialFields.provider.options, (option: HTMLOptionElement) => {
          option.hidden = option.disabled = option.value !== expected
        })
      }
      if (socialSummary) socialSummary.textContent = socialLoading ? socialTr('companion.section.social.summaryLoading') : !socialPayload ? socialTr('companion.section.social.summaryLoadFailed') : socialPayload.configError ? socialTr('companion.section.social.summaryConfigError') : socialScreen === 'catalog' ? socialTr('companion.section.social.summaryCatalog') : socialScreen === 'form' ? socialTr('companion.section.social.summaryForm', { name: platform.name }) : socialTr('companion.section.social.summaryDetail', { name: platform.name })
      renderSocialCatalog()
      renderSocialStatus()
      renderSocialNotices()
      renderSocialConnections()
    }

    function loadSocial(): void {
      const request = ++socialRequest
      socialLoading = true
      renderSocialView()
      socialApi('GET').then(payload => {
        if (request !== socialRequest) return
        socialPayload = payload
        socialLoading = false
        renderSocialView()
      }).catch(() => {
        if (request !== socialRequest) return
        socialPayload = null
        socialLoading = false
        renderSocialView()
      })
    }

    function renderSocial(): void {
      socialStartRefresh()
      if (!endpoint || typeof fetch !== 'function') {
        socialPayload = null
        renderSocialView()
        return
      }
      if (socialSummary) socialSummary.textContent = socialTr('companion.section.social.summaryLoading')
      loadSocial()
    }

    socialRefresh?.addEventListener('click', renderSocial)
    socialBack?.addEventListener('click', () => socialNavigate('catalog'))
    socialCancel?.addEventListener('click', () => socialNavigate('detail'))
    socialForm?.addEventListener('submit', event => { event.preventDefault(); socialSaveConfig() })
    socialNew?.addEventListener('click', () => { if (!socialNew.disabled && socialPlatformInfo().available) socialResetForm() })
    socialSave?.addEventListener('click', socialSaveConfig)
    socialDelete?.addEventListener('click', socialDeleteConnection)
    renderSocial()
  }
}
