/** 每个桌面文档只挂载一个独立页，接口由宿主按启用状态注入。 */
interface DesktopSectionConfig {
  readonly view: string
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
      ledger: [{ title: '今日零花钱', amount: 128, date: '初始贝壳', id: 1 }],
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
    if (directoryHint) directoryHint.textContent = '默认目录：' + (defaultDirectory || '大肥鱼 home 下的「个人资料」') + '。保存时自动创建，不移动已有资料。'
    const overviewFile = $('fish-profile-overview-file')
    if (overviewFile) overviewFile.textContent = config.profileOverviewFile
  }

  function persistPersona(next: Pick<PanelState, 'name' | 'prompt' | 'profileDirectory'>, successMessage: string): void {
    if (!endpoint) { toast('人格服务尚未连接，请刷新页面后再试。'); return }
    if (fileSaveTimer) { clearTimeout(fileSaveTimer); fileSaveTimer = null }
    const saveButton = $button('save-persona')
    const resetButton = $button('reset-persona')
    if (saveButton) saveButton.disabled = true
    if (resetButton) resetButton.disabled = true
    fileWriteQueue = fileWriteQueue.then(() => putPanelState(Object.assign({}, state, next)))
      .then(response => {
        if (!response.ok) return response.text().then(text => {
          let message = '保存失败：请检查目录格式、目录权限或 Host 状态。'
          try {
            const result: unknown = JSON.parse(text)
            if (result && typeof result === 'object' && 'error' in result) {
              const err = result.error
              if (typeof err === 'string') message = err
              else if (err && typeof err === 'object' && 'code' in err) {
                if (err.code === 'STALE_TARGET') message = '面板状态已更新，请刷新后重新保存人格设定。'
                else if (err.code === 'MIGRATION_BUSY') message = '数据迁移进行中，请稍后保存人格设定。'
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
        toast((error instanceof Error && error.message) || '人格设定保存失败，请重试。')
      })
      .finally(() => {
        if (saveButton) saveButton.disabled = false
        if (resetButton) resetButton.disabled = false
      })
  }

  $button('save-persona')?.addEventListener('click', () => {
    const name = ($input('fish-name')?.value || '').trim()
    if (!name) { toast('先给鱼鱼起个名字吧'); return }
    const prompt = (wrap.querySelector<HTMLTextAreaElement>('#fish-prompt')?.value || '').trim()
    const profileDirectory = ($input('fish-profile-directory')?.value || '').trim() || defaults().profileDirectory
    persistPersona({ name, prompt, profileDirectory }, '人格设定保存好啦！🐳')
  })
  $button('reset-persona')?.addEventListener('click', () => {
    const d = defaults()
    persistPersona({ name: d.name, prompt: d.prompt, profileDirectory: d.profileDirectory }, '人格已经恢复默认')
  })

  /* -------------------------------------------------------------- wallet */

  function renderWallet(): void {
    const big = $('wallet-big')
    if (big) big.replaceChildren(state.balance.toLocaleString('zh-CN') + ' ', makeEl('i', undefined, '贝壳'))
    const list = $('ledger-list')
    if (!list) return
    list.innerHTML = ''
    if (!state.ledger.length) {
      list.append(makeEl('div', 'cf-ledger-empty', '账本空空的，等鱼鱼的第一笔零花钱～'))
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
      toast('贝壳不够啦，先给鱼鱼发点零花钱！')
      return false
    }
    state.balance += amount
    state.ledger.unshift({
      title,
      amount,
      date: new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
      id: Date.now(),
    })
    if (state.ledger.length > 40) state.ledger = state.ledger.slice(0, 40)
    save()
    renderWallet()
    toast(amount > 0 ? '鱼鱼收到 ' + amount + ' 贝壳！' : '鱼鱼买到了「' + title + '」')
    return true
  }

  $$('[data-add]').forEach(button => {
    button.addEventListener('click', () => { transact(Number(button.dataset.add), '主人发的零花钱') })
  })
  $$('[data-spend]').forEach(button => {
    button.addEventListener('click', () => { transact(-Number(button.dataset.spend), button.dataset.item || '') })
  })
  $button('custom-add')?.addEventListener('click', () => {
    const input = $input('custom-money')
    const amount = Number(input?.value)
    if (!input || !Number.isInteger(amount) || amount < 1 || amount > 10000) {
      toast('请输入 1～10000 的整数贝壳')
      return
    }
    if (transact(amount, '主人发的零花钱')) input.value = ''
  })
  $button('clear-ledger')?.addEventListener('click', () => {
    ask('只清空收支记录，保留当前余额，确定吗？').then(ok => {
      if (!ok) return
      state.ledger = []
      save()
      renderWallet()
      toast('账本已经清空')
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
        diaryMessage('日记服务还没连上：刷新页面或检查桌面插件是否启动。', true)
        return
      }
      diarySelected = date
      markDiarySelection()
      if (diaryTitle) diaryTitle.textContent = date + ' 的日记'
      if (diaryBody) diaryBody.textContent = '正在翻开这一页…'
      const request = ++diaryRequest
      fetch(endpoint + '?date=' + encodeURIComponent(date), { cache: 'no-store' })
        .then(response => response.json().catch(() => null).then((payload: DiaryListPayload | null) => ({ ok: response.ok, payload })))
        .then(result => {
          if (request !== diaryRequest) return
          if (!result.ok || !result.payload || result.payload.ok !== true) throw new Error('read-failed')
          if (diaryBody) diaryBody.textContent = result.payload.content || '（这一页是空白的）'
        }).catch(() => {
          if (request !== diaryRequest) return
          if (diaryBody) diaryBody.textContent = '读取这篇日记失败，刷新再试。'
        })
    }

    function renderDiaryDates(payload: DiaryListPayload | null): void {
      const dates = payload && Array.isArray(payload.dates) ? payload.dates : []
      if (diaryCount) diaryCount.textContent = String(dates.length)
      if (!diaryDates) return
      clearNode(diaryDates)
      if (!dates.length) {
        if (diaryTitle) diaryTitle.textContent = '还没有日记'
        if (diaryBody) diaryBody.textContent = ''
        diaryMessage('还没有写过日记；让鱼鱼写一篇，或者让她用 fish_schedule 排一个每日提醒吧～', false)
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
        diaryMessage('日记服务还没连上：刷新页面或检查桌面插件是否启动。', true)
        return
      }
      const request = ++diaryRequest
      if (diaryDates && !diaryDates.firstChild) {
        diaryDates.appendChild(makeEl('div', 'cf-diary-empty', '正在翻鱼鱼的日记本…'))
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
          if (diaryTitle) diaryTitle.textContent = '日记'
          if (diaryBody) diaryBody.textContent = ''
          diaryMessage('读取日记列表失败：日记服务可能还没启动（请稍后再试）。', true)
        })
    }

    $('diary-refresh')?.addEventListener('click', renderDiary)
    renderDiary()
  }

  function mountSocial() {
    // Host 自动将外部社交消息投递到当前大肥鱼主会话；面板展示状态并提供失败重试。
    // 不创建或绑定独立社交会话，面板不提供直接发信按钮。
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
      { id: 'dingtalk', name: '钉钉', mark: '钉', description: '企业内部应用 · Stream 模式。用绑定码认领主人；主人私聊跟随当前主会话，其他发送者使用独立会话。回复自动回到本轮来源。', available: true },
      { id: 'discord', name: 'Discord', mark: 'D', description: '管理已有的 Discord 连接。', available: true },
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
        const label = !platform.available ? '暂未接入' : socialLoading ? '读取中' : !socialPayload || socialPayload.configError ? '状态不可用' : !rows.length ? '未配置' : warning ? '需要处理' : starting ? '连接中' : online === rows.length ? '已连接' : online ? '部分连接' : '未连接'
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
        card.appendChild(makeEl('span', 'cf-social-card-footer', (socialPayload && !socialLoading ? rows.length + ' 条配置 · ' + online + ' 条在线' : '等待连接状态') + '　查看详情 →'))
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
      connected: '已连接', starting: '连接中', disconnected: '未连接', error: '出错', identity_changed: '待确认新账号',
    }
    const INBOUND_REASON_LABELS: Readonly<Record<string, string>> = {
      'identity-mismatch': '身份不匹配', 'non-text': '非文本', 'unsupported-conversation': '会话类型不支持',
      'group-not-at': '群聊未@机器人', 'self-message': '机器人自身',
    }
    const REPLY_STATUS_LABELS: Readonly<Record<string, string>> = {
      waiting: '等待回复完成', pending: '等待发送', sending: '发送中', sent: '已发送',
      failed: '发送失败', unknown: '发送结果不确定，请勿重复发送', canceled: '已取消发送',
    }
    const HEALTH_LABELS: Readonly<Record<string, string>> = {
      healthy: 'Pong已确认', 'awaiting-pong': '等待Pong', unverified: '尚未验证',
      disconnected: '已断开', unmonitored: '未启用检测',
    }
    const SOCIAL_ERROR_LABELS: Readonly<Record<string, string>> = {
      SOCIAL_CONFIG_RECOVERY_REQUIRED: '原配置无法读取，已阻止覆盖；请先备份并修复配置文件',
      SOCIAL_HOST_CAPABILITY_UNAVAILABLE: '宿主暂不支持将收件箱消息交给模型处理，连接与收信不受影响',
      SOCIAL_TARGET_UNBOUND: '当前主会话没有可回复的社交消息来源',
      SOCIAL_NO_MAIN_SESSION: '等待当前主会话：请先打开大肥鱼聊天页面',
      SOCIAL_MAIN_SESSION_UNAVAILABLE: '等待当前主会话：请先打开大肥鱼聊天页面',
      SOCIAL_MAIN_SESSION_CHANGED: '主会话已切换，稍后重新投递',
      SOCIAL_DELIVERY_UNCERTAIN: '投递结果尚未确认，已停止重放；请核对主会话记录，避免重复投递',
      SOCIAL_DELIVERY_CAPACITY: '投递日志容量已满，请先核对未确认的投递记录',
      SOCIAL_MAIN_SESSION_INVALID: '当前主会话不可用，请重新打开大肥鱼聊天页面',
      SOCIAL_AGENT_BUSY: '当前主会话正在忙，稍后会自动投递',
      SOCIAL_BRIDGE_UNAVAILABLE: '主会话投递桥接不可用，请检查宿主支持或重新打开大肥鱼聊天页面',
      SOCIAL_BRIDGE_CLOSED: '桥接已关闭，请重启桌面端后再试',
      SOCIAL_MODEL_UNAVAILABLE: '还没有可用的默认模型',
      SOCIAL_READ_ONLY_UNAVAILABLE: '宿主没有 read-only 权限预设',
      SOCIAL_PERSISTENCE_UNVERIFIED: '无法确认会话已持久化，已拒绝继续',
      SOCIAL_SCOPE_STALE: '账号身份或消息绑定已变化，请重新查看对应会话',
      SOCIAL_NOT_CONNECTED: '连接还没建立（检查地址、凭证和 Provider）',
      SOCIAL_INVALID_CONFIG: '配置不合法（检查平台、接入方式、地址）',
      SOCIAL_INVALID_CONNECTION: '连接字段不合法或 ID 重复',
      SOCIAL_INVALID_ENDPOINT: '连接地址不合法，只能用 ws:// 或 wss://',
      SOCIAL_INSECURE_ENDPOINT: '远程连接必须使用 wss://',
      SOCIAL_TOKEN_REQUIRED: '远程连接必须填写凭证环境变量名',
      SOCIAL_DINGTALK_INVALID_CLIENT_ID: '请填写有效的钉钉 Client ID（AppKey，最多 256 字符）',
      SOCIAL_DINGTALK_INVALID_ROBOT_CODE: '请填写有效的钉钉 Robot Code（最多 256 字符，不默认使用 Client ID）',
      SOCIAL_DINGTALK_SECRET_MISSING: '未找到钉钉 Client Secret，请编辑连接并输入密钥',
      SOCIAL_DINGTALK_SECRET_INVALID: '钉钉 Client Secret 无效：不能全为空白，最多 8192 字符',
      SOCIAL_CREDENTIAL_MISSING: '未找到接入凭证，请检查环境变量及桌面端的进程环境',
      SOCIAL_EVENT_IDENTITY_MISMATCH: '收到的消息与当前机器人身份不匹配',
      SOCIAL_EVENT_REJECTED: '消息校验未通过，已拒绝接收',
      SOCIAL_CONNECT_FAILED: '连接失败，请检查应用配置、凭证和网络',
      SOCIAL_HEARTBEAT_TIMEOUT: '连接心跳超时，等待重连',
      SOCIAL_PONG_TIMEOUT: '未收到Pong，连接已判定失效并自动重连',
      SOCIAL_PING_FAILED: '发送Ping失败，等待自动重连',
      SOCIAL_HEARTBEAT_UNSUPPORTED: '当前传输不支持Ping/Pong，请检查依赖安装',
      SOCIAL_HANDSHAKE_TIMEOUT: '连接握手超时，请检查网络',
      SOCIAL_SOCKET_ERROR: '连接异常，请检查网络',
      SOCIAL_CONNECTION_LOST: '连接已断开，等待重连',
      SOCIAL_INVALID_TEXT: '消息正文不合法',
      SOCIAL_UNSUPPORTED_TARGET: '不支持向该会话发送消息',
      SOCIAL_REPLY_UNSUPPORTED: '钉钉当前不支持指定引用消息，请使用普通文本回复',
      SOCIAL_WEBHOOK_EXPIRED: '回复地址已过期，需要收到一条新消息后才能回复',
      SOCIAL_DINGTALK_ROUTES_LOAD_FAILED: '本机回复地址读取失败，请检查存储状态',
      SOCIAL_DINGTALK_ROUTES_WRITE_FAILED: '本机回复地址保存失败，请检查存储状态',
      SOCIAL_NO_OWNER_CHAT: '尚未绑定主人，请生成绑定码并私聊机器人发送',
      SOCIAL_OWNER_CHANGED: '主人绑定发生变化，已停止本次投递以避免串话',
      SOCIAL_PEER_SESSION_INVALID: '访客会话隔离校验失败，已拒绝投递',
      SOCIAL_PAIRING_UNAVAILABLE: '当前连接暂不支持主人配对',
      SOCIAL_PEER_STORAGE_UNCERTAIN: '绑定存储未确认，已暂停身份授权',
      SOCIAL_REPLY_MIXED_TURN: '本轮混入了其他输入，已停止自动发送以免发错',
      SOCIAL_REPLY_TURN_INTERRUPTED: '本轮未正常完成，未自动发送',
      SOCIAL_REPLY_FINAL_MISSING: '本轮没有可发送的最终正文',
      SOCIAL_REPLY_EMPTY: '本轮没有文本回复',
      SOCIAL_REPLY_TOO_LARGE: '回复超过单条发送长度限制，未自动发送',
      SOCIAL_REPLY_EVIDENCE_MISSING: '等待会话记录确认',
      SOCIAL_REPLY_EVIDENCE_MISMATCH: '会话记录校验不一致，已停止自动发送',
      SOCIAL_REPLY_STORAGE_UNCERTAIN: '回复记录保存状态不确定，已停止发送',
      SOCIAL_REPLY_CAPACITY: '回复记录容量已满，请先处理保存记录',
      SOCIAL_SEND_FAILED: '发送失败，请检查连接状态',
      SOCIAL_SEND_UNKNOWN: '无法确认是否已发送，请勿重复发送',
      SOCIAL_UNSUPPORTED_PROVIDER: '这个平台不支持该接入方式',
      SOCIAL_PLATFORM_MISMATCH: '接入方式和平台不匹配',
      SOCIAL_CONFIRMATION_STALE: '待确认身份已变化，请先刷新',
      SOCIAL_RATE_LIMITED: '发送太频繁，稍后再试',
      SOCIAL_BACKPRESSURE: '处理队列已满，稍后再试',
    }

    function socialErrorMessage(error: unknown): string {
      const code = error && typeof error === 'object' && 'message' in error && error.message ? String(error.message) : ''
      if (code === 'social-unavailable') return '社交服务还没连上'
      return labelOf(SOCIAL_ERROR_LABELS, code) || code || '未知错误'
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
      if (!ref) return '未知会话'
      const kind = ref.type === 'direct' ? '私聊' : ref.type === 'group' ? '群' : '频道'
      const id = ref.type === 'channel' ? String(ref.guildId || '') + '/' + String(ref.id || '') : String(ref.id || '')
      return kind + ' · ' + id
    }

    function socialResetForm(): void {
      socialEditing = -1
      if (socialFormTitle) socialFormTitle.textContent = '新增连接'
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
      if (socialFormTitle) socialFormTitle.textContent = '编辑连接 · ' + connection.id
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
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('连接 ID 只能用字母、数字、下划线和连字符')
      const platform = socialFields.platform ? socialFields.platform.value : 'dingtalk'
      if (platform === 'dingtalk') {
        const clientId = String(socialFields.clientId?.value || '').trim()
        const clientSecret = String(socialFields.clientSecret?.value || '')
        const robotCode = String(socialFields.robotCode?.value || '').trim()
        if (!clientId || clientId.length > 256) throw new Error('请填写有效的 Client ID（AppKey，最多 256 字符）')
        if (!robotCode || robotCode.length > 256) throw new Error('请填写有效的 Robot Code（最多 256 字符，不默认使用 Client ID）')
        const saved = socialPayload?.config?.connections || []
        const previous = typeof socialEditing === 'number' && socialEditing >= 0 ? saved[socialEditing] : null
        const canKeepSecret = previous && previous.platform === 'dingtalk' && previous.clientSecretSet === true && previous.id === id && previous.clientId === clientId && previous.robotCode === robotCode
        if (!clientSecret && !canKeepSecret) throw new Error('请填写 Client Secret；新增、迁移旧配置或更改连接 ID / Client ID / Robot Code 时需重新输入密钥')
        if (clientSecret.length > 8192 || (clientSecret && !clientSecret.trim())) throw new Error('Client Secret 不能全为空白，最多 8192 字符')
        const dingtalk: SocialConnectionConfig = { id, platform: 'dingtalk', provider: 'dingtalk-stream', clientId, robotCode }
        if (clientSecret) dingtalk.clientSecret = clientSecret
        else dingtalk.clientSecretSet = true
        return dingtalk
      }
      if (platform !== 'discord') throw new Error('请选择可用的社交平台')
      const ep = String(socialFields.endpoint?.value || '').trim()
      if (!ep) throw new Error('请填写连接地址')
      if (ep.length > 2048) throw new Error('连接地址太长')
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
          socialFormError.textContent = '保存失败：' + socialErrorMessage(error)
          socialFormError.hidden = false
        }
        toast('操作失败：' + socialErrorMessage(error))
        renderSocialView()
      })
    }

    function socialSaveConfig(): void {
      if (!socialPayload) { toast('社交状态还没读出来，先点刷新'); return }
      if (socialPayload.configError || !socialPayload.config) { toast('配置读取失败，已阻止覆盖；请先备份并修复配置文件'); return }
      let connection: SocialConnectionConfig
      try {
        connection = socialReadForm()
      } catch (error: unknown) {
        const message = (error instanceof Error && error.message) || '配置不完整'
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
          toast('已经有一条同名连接了')
          return
        }
      }
      if (typeof socialEditing === 'number' && socialEditing >= 0 && socialEditing < connections.length) {
        connections[socialEditing] = connection
      } else {
        if (connections.length >= 16) { toast('最多 16 条连接'); return }
        connections.push(connection)
      }
      cfg.connections = connections
      socialSubmit({ action: 'configure', config: cfg }, '配置已保存')
    }

    function socialDeleteConnection(): void {
      const sourceConfig = socialPayload?.config
      if (!sourceConfig) return
      if (typeof socialEditing !== 'number' || socialEditing < 0) { toast('先选中一条连接'); return }
      const connection = (sourceConfig.connections || [])[socialEditing]
      if (!connection) return
      ask('删除连接「' + connection.id + '」？已缓存的消息和身份记录不会被自动清理。').then(ok => {
        if (!ok) return
        const cfg: { version: number; connections: SocialConnectionConfig[] } = JSON.parse(JSON.stringify(sourceConfig))
        cfg.version = 1
        cfg.connections = (cfg.connections || []).filter(item => !item || item.id !== connection.id)
        socialBusy = true
        socialApi('POST', { action: 'configure', config: cfg }).then(() => {
          socialBusy = false
          toast('连接已删除')
          socialClearSecret()
          socialEditing = null
          socialScreen = 'detail'
          loadSocial()
        }).catch((error: unknown) => {
          socialBusy = false
          toast('删除失败：' + socialErrorMessage(error))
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
        if (status === 'viewed') toast('已投递到对应会话')
        else if (status === 'empty') toast('这里暂时没有待投递消息')
        else if (status === 'busy') toast('当前主会话正在忙，稍后会自动投递')
        else if (status === 'pending') toast('等待当前主会话：请先打开大肥鱼聊天页面，消息将自动投递')
        else toast('投递状态已更新')
        loadSocial()
      }).catch((error: unknown) => {
        socialBusy = false
        toast('投递失败：' + socialErrorMessage(error))
        loadSocial()
      })
    }

    function socialConfirmIdentity(connectionId: string): void {
      const records = Array.isArray(socialPayload?.identities) ? socialPayload.identities : []
      let pending: { displayName?: string; protocolUserId?: string } | null = null
      for (const row of records) {
        if (row?.identity?.connectionId === connectionId) pending = row.pending || null
      }
      if (!pending) { toast('没有待确认的新账号，先点刷新'); return }
      const pendingUser = pending
      ask('确认这条连接换成新账号「' + (pendingUser.displayName || pendingUser.protocolUserId) + '」？旧会话和待发消息不会自动迁移。').then(ok => {
        if (!ok) return
        socialSubmit({ action: 'confirm_identity', connectionId, expectedProtocolUserId: pendingUser.protocolUserId }, '已确认新账号')
      })
    }

    function socialStatusRow(label: string, value: string, warning?: boolean): HTMLElement {
      const row = document.createElement('div')
      row.appendChild(makeEl('span', undefined, label + '：'))
      row.appendChild(makeEl('b', warning ? 'warn' : undefined, value))
      return row
    }

    function renderSocialStatus(): void {
      if (!socialStatusBox) return
      clearNode(socialStatusBox)
      if (!socialPayload) return
      socialStatusBox.appendChild(socialStatusRow('已配置连接', socialConnections(socialPlatform).length + ' 条'))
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
        const skipped = skippedParts.join('、')
        socialStatusBox.appendChild(socialStatusRow('本次运行收信', '回调 ' + callback + ' 条 · 入库 ' + accepted + ' · 重复 ' + duplicate + ' · 忽略 ' + ignored + ' · 拒绝 ' + rejected + (skipped ? '（' + skipped + '）' : ''), rejected > 0))
      } else {
        socialStatusBox.appendChild(socialStatusRow('本次运行收信', '还没有收到平台推送的消息'))
      }
      socialStatusBox.appendChild(socialStatusRow('主动发送', ownerAvailable ? '已绑定主人：仅向绑定的钉钉私聊发送' : '未绑定：生成绑定码，并在钉钉私聊发送给机器人', !ownerAvailable))
      socialStatusBox.appendChild(socialStatusRow('消息投递', '主人私聊进入当前主会话；其他发送者与群聊使用独立会话'))
      socialStatusBox.appendChild(socialStatusRow('聊天显示', '只显示消息正文，不添加渠道或发送者标签'))
      socialStatusBox.appendChild(socialStatusRow('回复方式', '鱼鱼的正常回复由后台自动发送，无需额外发送操作'))
      socialStatusBox.appendChild(socialStatusRow('当前主会话', bridge.targetSessionId || '尚未就绪：请先打开大肥鱼聊天页面', !bridge.targetSessionId))
      const reason = typeof bridge.reason === 'string' ? bridge.reason : typeof bridge.lastError === 'string' ? bridge.lastError : typeof bridge.error === 'string' ? bridge.error : ''
      const deliveryStatus = reason ? labelOf(SOCIAL_ERROR_LABELS, reason) || reason : bridge.available ? (bridge.pending ? '有消息等待投递，稍后自动继续' : '自动投递已就绪') : '等待当前主会话：请先打开大肥鱼聊天页面'
      socialStatusBox.appendChild(socialStatusRow('投递状态', deliveryStatus, Boolean(reason) || !bridge.available))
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
        replyGroups.forEach((count, label) => { parts.push(label + ' ' + count + ' 条') })
        socialStatusBox.appendChild(socialStatusRow('最近回复（最多 10 条）', parts.join('；'), replyWarning))
      }
      if (socialPayload.configPath) socialStatusBox.appendChild(socialStatusRow('配置文件', socialPayload.configPath))
      if (socialPayload.configError) {
        socialStatusBox.appendChild(makeEl('div', 'cf-social-error', '配置错误：' + (labelOf(SOCIAL_ERROR_LABELS, socialPayload.configError) || socialPayload.configError) + '（原文件已保留，保存已阻止；请先备份并修复此文件）'))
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
        socialNotices.appendChild(makeEl('div', 'cf-social-empty', '还没有收到消息。'))
        return
      }
      for (const notice of notices) {
        const row = makeEl('div', 'cf-social-row')
        const info = document.createElement('div')
        info.appendChild(makeEl('span', undefined, socialConversationLabel(notice.conversation)))
        if (notice.mentionsSelf) info.appendChild(makeEl('span', 'cf-social-chip ok', '提到了鱼鱼'))
        if (notice.hasGap) info.appendChild(makeEl('span', 'cf-social-chip bad', '有消息过期'))
        info.appendChild(makeEl('small', undefined, notice.unreadCount + ' 条待投递 · ' + (notice.connectionId || '')))
        row.appendChild(info)
        const actions = makeEl('div', 'cf-social-actions')
        const viewBtn = document.createElement('button')
        viewBtn.type = 'button'
        viewBtn.className = 'primary-mini'
        viewBtn.textContent = '重试投递'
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
        const msg = !info.available ? '当前版本尚未接入钉钉驱动，暂不能配置连接。' : socialLoading ? '正在读取已配置连接…' : !socialPayload || socialPayload.configError ? '连接配置读取失败，请刷新重试或检查配置文件。' : '还没有配置 ' + info.name + ' 连接。点击「新增连接」开始配置。'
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
        info.appendChild(makeEl('span', 'cf-social-chip ' + (connection.status === 'connected' ? 'ok' : connection.status === 'error' || connection.status === 'identity_changed' ? 'bad' : ''), labelOf(SOCIAL_STATUS_LABELS, connection.status) || connection.status || '未启用'))
        const identity = connection.identity
        const reason = labelOf(SOCIAL_ERROR_LABELS, connection.reason) || connection.reason
        info.appendChild(makeEl('small', undefined, (identity ? '身份：' + (identity.displayName || identity.protocolUserId) : '还没有确认身份') + (reason ? ' · ' + reason : '')))
        if (connection.endpoint) info.appendChild(socialStatusRow('连接地址', connection.endpoint))
        if (connection.platform === 'dingtalk') {
          info.appendChild(socialStatusRow('Client ID', connection.clientId || '未设置'))
          info.appendChild(socialStatusRow('Client Secret', connection.clientSecretSet ? '已保存（不回显）' : '需输入密钥'))
          info.appendChild(socialStatusRow('Robot Code', connection.robotCode || '未设置'))
          info.appendChild(socialStatusRow('主人绑定', connection.owner?.bound ? '已绑定 · 主人私聊跟随当前主会话' : '未绑定 · 其他人各自使用独立会话'))
          const pairing = socialPairCodes[connection.connectionId]
          if (pairing && pairing.expiresAt > Date.now()) {
            const pairingCode = document.createElement('input')
            pairingCode.type = 'text'
            pairingCode.readOnly = true
            pairingCode.value = pairing.code
            pairingCode.setAttribute('aria-label', '主人绑定码（请私聊机器人发送，勿转发）')
            pairingCode.addEventListener('click', function () { this.select() })
            info.appendChild(pairingCode)
            info.appendChild(socialStatusRow('绑定操作', '复制上面的完整绑定码，在钉钉私聊机器人发送。10分钟内有效，仅用一次；勿发到群里。'))
          }
          const transport = connection.connection
          if (transport) {
            info.appendChild(socialStatusRow('连接诊断', '连接次数 ' + transport.connects + ' · 最近断开 ' + (labelOf(SOCIAL_ERROR_LABELS, transport.lastReason) || transport.lastReason || '无')))
            info.appendChild(socialStatusRow('心跳检测', (labelOf(HEALTH_LABELS, transport.health) || '旧版：无主动检测') + ' · Ping ' + (transport.pings || 0) + ' / Pong ' + (transport.pongs || 0) + ' · 超时 ' + (transport.pongTimeouts || 0), transport.health === 'disconnected' || transport.health === 'unmonitored'))
            if (transport.lastPongAt) info.appendChild(socialStatusRow('最近Pong', new Date(transport.lastPongAt).toLocaleTimeString() + ' · 往返 ' + transport.lastPongRttMs + 'ms（仅验证连接，不保证平台已推送消息）'))
          }
        } else {
          info.appendChild(socialStatusRow('凭证引用', connection.tokenEnv || '未设置'))
        }
        row.appendChild(info)
        const actions = makeEl('div', 'cf-social-actions')
        if (connection.platform === 'dingtalk') {
          const pair = document.createElement('button')
          pair.type = 'button'
          pair.textContent = connection.owner?.bound ? '生成改绑码' : '生成绑定码'
          pair.disabled = socialBusy || socialLoading || connection.status !== 'connected'
          pair.addEventListener('click', () => {
            if (socialBusy) return
            socialBusy = true
            renderSocialView()
            socialApi('POST', { action: 'pair_owner', connectionId: connection.connectionId }).then(payload => {
              if (payload.result && typeof payload.result.code === 'string' && typeof payload.result.expiresAt === 'number') {
                socialPairCodes[connection.connectionId] = { code: payload.result.code, expiresAt: payload.result.expiresAt }
              }
              toast('绑定码已生成，请私聊机器人发送。新码会替换旧码。')
            }).catch((error: unknown) => {
              toast((error instanceof Error && error.message) || '生成绑定码失败')
            }).finally(() => { socialBusy = false; renderSocialView() })
          })
          actions.appendChild(pair)
        }
        if (pendingIds.has(connection.connectionId)) {
          const confirmBtn = document.createElement('button')
          confirmBtn.type = 'button'
          confirmBtn.textContent = '确认新账号'
          confirmBtn.addEventListener('click', () => socialConfirmIdentity(connection.connectionId))
          actions.appendChild(confirmBtn)
        }
        const edit = document.createElement('button')
        edit.type = 'button'
        edit.textContent = '编辑'
        edit.addEventListener('click', () => {
          const idx = configIndexById.get(connection.connectionId)
          if (idx !== undefined) { socialSelect(idx); return }
          toast('这条连接不在当前配置里')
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
      if (socialDetailTitle) socialDetailTitle.textContent = platform.name + ' · 渠道详情'
      if (socialDetailDescription) socialDetailDescription.textContent = platform.description
      const unavailable = socialBusy || socialLoading || !socialPayload || !socialPayload.config || Boolean(socialPayload.configError)
      if (socialNew) { socialNew.hidden = !platform.available; socialNew.disabled = unavailable }
      if (socialSave) { socialSave.disabled = unavailable; socialSave.textContent = socialBusy ? '保存中…' : '保存' }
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
      if (socialSummary) socialSummary.textContent = socialLoading ? '正在读取社交连接…' : !socialPayload ? '读取社交状态失败，请刷新重试。' : socialPayload.configError ? '配置读取失败，已阻止修改。进入详情查看原因。' : socialScreen === 'catalog' ? '选择一个渠道，查看连接与配置信息。' : socialScreen === 'form' ? '配置连接 · ' + platform.name : '已配置渠道 · ' + platform.name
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
      if (socialSummary) socialSummary.textContent = '正在读取社交连接…'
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
