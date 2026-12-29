/** 每个桌面文档只挂载一个独立页，接口由宿主按启用状态注入。 */
function mountDesktopSection(wrap, config) {
  'use strict'

  const { view, endpoint } = config
  const $ = id => wrap.querySelector('#' + id)
  const $$ = selector => wrap.querySelectorAll(selector)
  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild)
  }

  function focusNode(node) {
    if (node && typeof node.focus === 'function') {
      try {
        node.focus()
      } catch (error) {
        /* best effort */
      }
    }
  }
  var toastTimer = null
  function toast(message) {
    var el = $('toast')
    if (!el) return
    el.textContent = message
    el.classList.add('show')
    if (toastTimer) {
      clearTimeout(toastTimer)
    }
    toastTimer = setTimeout(function () {
      el.classList.remove('show')
    }, 2200)
  }

  /* ------------------------------------------------------------- confirm */

  var confirmEl = $('dfy-confirm')
  var confirmText = $('dfy-confirm-text')
  var confirmOk = $('dfy-confirm-ok')
  var confirmCancel = $('dfy-confirm-cancel')
  var confirmResolve = null
  var confirmReturnFocus = null

  function ask(message) {
    confirmReturnFocus = document.activeElement
    confirmText.textContent = message
    confirmEl.hidden = false
    return new Promise(function (resolve) {
      confirmResolve = function (value) {
        confirmEl.hidden = true
        confirmResolve = null
        focusNode(confirmReturnFocus)
        confirmReturnFocus = null
        resolve(value)
      }
      focusNode(confirmOk)
    })
  }
  function finishConfirm(value) {
    if (confirmResolve) confirmResolve(value)
  }
  function onConfirmKeydown(event) {
    if (!confirmResolve) return
    if (event.key === 'Escape') {
      event.preventDefault()
      finishConfirm(false)
      return
    }
    if (event.key !== 'Tab') return
    var nodes = confirmEl.querySelectorAll('button:not(:disabled)')
    var focusables = []
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getClientRects().length) focusables.push(nodes[i])
    }
    if (!focusables.length) return
    var first = focusables[0]
    var last = focusables[focusables.length - 1]
    var active = document.activeElement
    var inside = focusables.indexOf(active) !== -1
    if (event.shiftKey && (active === first || !inside)) {
      event.preventDefault()
      focusNode(last)
    } else if (!event.shiftKey && (active === last || !inside)) {
      event.preventDefault()
      focusNode(first)
    }
  }
  document.addEventListener('keydown', onConfirmKeydown)
  if (confirmOk) confirmOk.addEventListener('click', function () { finishConfirm(true) })
  if (confirmCancel) confirmCancel.addEventListener('click', function () { finishConfirm(false) })

  if (view === 'diary') return mountDiary()
  if (view === 'social') return mountSocial()

  // 钱包和人格共用同一份面板状态，写入时保留其他字段与版本校验。
  const KEY = config.panelStateKey
  var fileSaveTimer = null
  var stateGeneration = 0
  var fileWriteQueue = Promise.resolve()

  function defaults() {
    return {
      name: '大肥鱼',
      prompt: config.defaultPanelPrompt,
      profileDirectory: config.profileDirectory || '',
      balance: 128,
      ledger: [{ title: '今日零花钱', amount: 128, date: '初始贝壳', id: 1 }],
    }
  }

  function readStored() {
    try {
      return localStorage.getItem(KEY)
    } catch (error) {
      /* storage unavailable */
      return null
    }
  }

  var state
  try {
    var raw = JSON.parse(readStored())
    var base = defaults()
    state = raw && typeof raw === 'object' ? Object.assign(base, raw) : base
    if (!Array.isArray(state.ledger)) state = defaults()
  } catch (error) {
    state = defaults()
  }

  function saveLocal() {
    try {
      localStorage.setItem(KEY, JSON.stringify(state))
    } catch (error) {
      /* storage full or blocked */
    }
  }

  function scheduleFileSave(delay) {
    if (!endpoint || typeof fetch !== 'function') return
    if (fileSaveTimer) {
      clearTimeout(fileSaveTimer)
    }
    fileSaveTimer = setTimeout(function () {
      fileSaveTimer = null
      fileWriteQueue = fileWriteQueue.then(function () {
        return putPanelState(state).then(function (response) {
          if (response.status === 409) return hydrateFromFile()
        })
      }).catch(function () {
        /* the file may be unavailable; localStorage remains the cache */
      })
    }, delay === undefined ? 250 : delay)
  }

  function putPanelState(payload) {
    return fetch(endpoint, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, generation: stateGeneration, savedAt: new Date().toISOString(), state: payload }),
    }).then(function (response) {
      if (response.status === 204) stateGeneration += 1
      return response
    })
  }

  function save() {
    saveLocal()
    scheduleFileSave()
  }

  function hydrateFromFile() {
    if (!endpoint || typeof fetch !== 'function') return
    return fetch(endpoint, {
      cache: 'no-store',
    }).then(function (response) {
      return response.ok ? response.json() : null
    }).then(function (payload) {
      if (!payload || !payload.state || typeof payload.state !== 'object') {
        /* first run: persist the localStorage/default state into the file */
        scheduleFileSave(0)
        return
      }
      if (Number.isSafeInteger(payload.generation) && payload.generation >= 0) stateGeneration = payload.generation
      var merged = defaults()
      Object.keys(payload.state).forEach(function (key) {
        merged[key] = payload.state[key]
      })
      if (!Array.isArray(merged.ledger)) {
        scheduleFileSave(0)
        return
      }
      state = merged
      saveLocal()
      renderPersona()
      renderWallet()
    }).catch(function () {
      /* bootstrap unavailable or route offline: localStorage only */
    })
  }

  /* ------------------------------------------------------------- persona */

  function renderPersona() {
    var name = $('fish-name')
    var prompt = $('fish-prompt')
    if (!name || !prompt) return
    name.value = state.name
    prompt.value = state.prompt
    var directory = $('fish-profile-directory')
    var directoryHint = $('fish-profile-directory-default')
    var defaultDirectory = defaults().profileDirectory
    if (directory) directory.value = typeof state.profileDirectory === 'string' && state.profileDirectory.trim() ? state.profileDirectory : defaultDirectory
    if (directoryHint) directoryHint.textContent = '默认目录：' + (defaultDirectory || '大肥鱼 home 下的「个人资料」') + '。保存时自动创建，不移动已有资料。'
    var overviewFile = $('fish-profile-overview-file')
    if (overviewFile) overviewFile.textContent = config.profileOverviewFile
  }

  function persistPersona(next, successMessage) {
    if (!endpoint) { toast('人格服务尚未连接，请刷新页面后再试。'); return }
    if (fileSaveTimer) { clearTimeout(fileSaveTimer); fileSaveTimer = null }
    var saveButton = $('save-persona'), resetButton = $('reset-persona')
    if (saveButton) saveButton.disabled = true
    if (resetButton) resetButton.disabled = true
    fileWriteQueue = fileWriteQueue.then(function () {
      return putPanelState(Object.assign({}, state, next))
    }).then(function (response) {
      if (!response.ok) return response.text().then(function (text) {
        var message = '保存失败：请检查目录格式、目录权限或 Host 状态。'
        try {
          var result = JSON.parse(text)
          if (typeof result.error === 'string') message = result.error
          else if (result.error && result.error.code === 'STALE_TARGET') message = '面板状态已更新，请刷新后重新保存人格设定。'
          else if (result.error && result.error.code === 'MIGRATION_BUSY') message = '数据迁移进行中，请稍后保存人格设定。'
        } catch (ignored) {}
        throw new Error(message)
      })
      Object.assign(state, next)
      saveLocal()
      renderPersona()
      toast(successMessage)
    }).catch(function (error) { toast(error.message || '人格设定保存失败，请重试。') })
      .finally(function () { if (saveButton) saveButton.disabled = false; if (resetButton) resetButton.disabled = false })
  }

  var savePersona = $('save-persona')
  if (savePersona) {
    savePersona.addEventListener('click', function () {
      var name = $('fish-name').value.trim()
      if (!name) {
        toast('先给鱼鱼起个名字吧')
        return
      }
      persistPersona({ name: name, prompt: $('fish-prompt').value.trim(), profileDirectory: $('fish-profile-directory').value.trim() || defaults().profileDirectory }, '人格设定保存好啦！🐳')
    })
  }
  var resetPersona = $('reset-persona')
  if (resetPersona) {
    resetPersona.addEventListener('click', function () {
      var d = defaults()
      persistPersona({ name: d.name, prompt: d.prompt, profileDirectory: d.profileDirectory }, '人格已经恢复默认')
    })
  }

  /* -------------------------------------------------------------- wallet */

  function renderWallet() {
    var big = $('wallet-big')
    if (big) big.replaceChildren(state.balance.toLocaleString('zh-CN') + ' ', Object.assign(document.createElement('i'), { textContent: '贝壳' }))
    var list = $('ledger-list')
    if (!list) return
    list.innerHTML = ''
    if (!state.ledger.length) {
      var empty = document.createElement('div')
      empty.className = 'cf-ledger-empty'
      empty.textContent = '账本空空的，等鱼鱼的第一笔零花钱～'
      list.append(empty)
      return
    }
    state.ledger.slice(0, 15).forEach(function (item) {
      var row = document.createElement('div')
      row.className = 'cf-ledger-row'
      var main = document.createElement('span')
      var title = document.createElement('span')
      title.textContent = item.title
      var date = document.createElement('small')
      date.textContent = '  ' + item.date
      main.append(title, date)
      var amount = document.createElement('b')
      amount.className = item.amount < 0 ? 'negative' : ''
      amount.textContent = (item.amount > 0 ? '+' : '') + item.amount
      row.append(main, amount)
      list.append(row)
    })
  }

  function transact(amount, title) {
    if (amount < 0 && state.balance + amount < 0) {
      toast('贝壳不够啦，先给鱼鱼发点零花钱！')
      return false
    }
    state.balance += amount
    state.ledger.unshift({
      title: title,
      amount: amount,
      date: new Date().toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }),
      id: Date.now(),
    })
    state.ledger = state.ledger.slice(0, 40)
    save()
    renderWallet()
    toast(amount > 0 ? '鱼鱼收到 ' + amount + ' 贝壳！' : '鱼鱼买到了「' + title + '」')
    return true
  }

  $$('[data-add]').forEach(function (button) {
    button.addEventListener('click', function () {
      transact(Number(button.dataset.add), '主人发的零花钱')
    })
  })
  $$('[data-spend]').forEach(function (button) {
    button.addEventListener('click', function () {
      transact(-Number(button.dataset.spend), button.dataset.item)
    })
  })
  var customAdd = $('custom-add')
  if (customAdd) {
    customAdd.addEventListener('click', function () {
      var input = $('custom-money')
      var amount = Number(input.value)
      if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
        toast('请输入 1～10000 的整数贝壳')
        return
      }
      if (transact(amount, '主人发的零花钱')) input.value = ''
    })
  }
  var clearLedger = $('clear-ledger')
  if (clearLedger) {
    clearLedger.addEventListener('click', function () {
      ask('只清空收支记录，保留当前余额，确定吗？').then(function (ok) {
        if (!ok) return
        state.ledger = []
        save()
        renderWallet()
        toast('账本已经清空')
      })
    })
  }

  renderPersona()
  renderWallet()
  hydrateFromFile()
  window.addEventListener('chonkyfish:migration-complete', hydrateFromFile)

  function mountDiary() {
    var diaryDates = $('diary-dates')
    var diaryCount = $('diary-count')
    var diaryTitle = $('diary-title')
    var diaryBody = $('diary-body')
    var diaryRefresh = $('diary-refresh')
    var diaryRequest = 0
    var diarySelected = ''

    function diaryMessage(text, isError) {
      if (!diaryDates) return
      clearNode(diaryDates)
      var box = document.createElement('div')
      box.className = isError ? 'cf-diary-error' : 'cf-diary-empty'
      box.textContent = text
      diaryDates.appendChild(box)
    }

    function markDiarySelection() {
      if (!diaryDates) return
      var buttons = diaryDates.querySelectorAll('[data-diary-date]')
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].classList.toggle('active', buttons[i].dataset.diaryDate === diarySelected)
      }
    }

    function showDiaryDate(date) {
      if (diaryTitle) diaryTitle.textContent = date + ' 的日记'
    }

    function loadDiary(date) {
      if (!endpoint || typeof fetch !== 'function') {
        diaryMessage('日记服务还没连上：刷新页面或检查桌面插件是否启动。', true)
        return
      }
      diarySelected = date
      markDiarySelection()
      showDiaryDate(date)
      if (diaryBody) diaryBody.textContent = '正在翻开这一页…'
      var request = ++diaryRequest
      fetch(endpoint + '?date=' + encodeURIComponent(date), {
        cache: 'no-store',
      }).then(function (response) {
        return response.json().catch(function () { return null }).then(function (payload) {
          return { ok: response.ok, payload: payload }
        })
      }).then(function (result) {
        if (request !== diaryRequest) return
        if (!result.ok || !result.payload || result.payload.ok !== true) {
          throw new Error('read-failed')
        }
        if (diaryBody) diaryBody.textContent = result.payload.content || '（这一页是空白的）'
      }).catch(function () {
        if (request !== diaryRequest) return
        if (diaryBody) diaryBody.textContent = '读取这篇日记失败，刷新再试。'
      })
    }

    function renderDiaryDates(payload) {
      var dates = payload && Array.isArray(payload.dates) ? payload.dates : []
      if (diaryCount) diaryCount.textContent = String(dates.length)
      if (!diaryDates) return
      clearNode(diaryDates)
      if (dates.length === 0) {
        if (diaryTitle) diaryTitle.textContent = '还没有日记'
        if (diaryBody) diaryBody.textContent = ''
        diaryMessage('还没有写过日记；让鱼鱼写一篇，或者让她用 fish_schedule 排一个每日提醒吧～', false)
        return
      }
      dates.forEach(function (date) {
        var button = document.createElement('button')
        button.type = 'button'
        button.className = 'cf-diary-date'
        button.dataset.diaryDate = date
        button.textContent = date
        button.addEventListener('click', function () { loadDiary(date) })
        diaryDates.appendChild(button)
      })
      if (diarySelected && dates.indexOf(diarySelected) === -1) diarySelected = ''
      loadDiary(diarySelected || dates[0])
    }

    function renderDiary() {
      if (!endpoint || typeof fetch !== 'function') {
        diaryMessage('日记服务还没连上：刷新页面或检查桌面插件是否启动。', true)
        return
      }
      var request = ++diaryRequest
      if (diaryDates && !diaryDates.firstChild) {
        var loading = document.createElement('div')
        loading.className = 'cf-diary-empty'
        loading.textContent = '正在翻鱼鱼的日记本…'
        diaryDates.appendChild(loading)
      }
      fetch(endpoint + '?limit=60', {
        cache: 'no-store',
      }).then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      }).then(function (payload) {
        if (request !== diaryRequest) return
        if (!payload || payload.ok !== true) throw new Error('list-failed')
        renderDiaryDates(payload)
      }).catch(function () {
        if (request !== diaryRequest) return
        if (diaryDates) clearNode(diaryDates)
        if (diaryTitle) diaryTitle.textContent = '日记'
        if (diaryBody) diaryBody.textContent = ''
        diaryMessage('读取日记列表失败：日记服务可能还没启动（请稍后再试）。', true)
      })
    }

    if (diaryRefresh) diaryRefresh.addEventListener('click', function () { renderDiary() })
    renderDiary()
  }

  function mountSocial() {
    // Host 自动将外部社交消息投递到当前大肥鱼主会话；面板展示状态并提供失败重试。
    // 不创建或绑定独立社交会话，面板不提供直接发信按钮。
    var socialRefresh = $('social-refresh')
    var socialNew = $('social-new')
    var socialDelete = $('social-delete')
    var socialSave = $('social-save')
    var socialSummary = $('social-summary')
    var socialStatusBox = $('social-status')
    var socialNotices = $('social-notices')
    var socialUnreadCount = $('social-unread-count')
    var socialList = $('social-list')
    var socialFormTitle = $('social-form-title')
    var socialCatalog = $('social-catalog')
    var socialDetail = $('social-detail')
    var socialDetailTitle = $('social-detail-title')
    var socialDetailDescription = $('social-detail-description')
    var socialForm = $('social-form')
    var socialFormError = $('social-form-error')
    var socialBack = $('social-back')
    var socialCancel = $('social-cancel')
    var socialScreen = 'catalog'
    var socialPlatform = 'dingtalk'
    var socialLoading = false
    var SOCIAL_PLATFORMS = [
      { id: 'dingtalk', name: '钉钉', mark: '钉', description: '企业内部应用 · Stream 模式。用绑定码认领主人；主人私聊跟随当前主会话，其他发送者使用独立会话。回复自动回到本轮来源。', available: true },
      { id: 'discord', name: 'Discord', mark: 'D', description: '管理已有的 Discord 连接。', available: true }
    ]

    function socialPlatformInfo() {
      return SOCIAL_PLATFORMS.filter(function (item) { return item.id === socialPlatform })[0] || SOCIAL_PLATFORMS[0]
    }

    // Merge saved configuration with live status so disabled/offline connections remain visible.
    function socialConnections(platform) {
      var live = socialPayload && socialPayload.connections || []
      var saved = socialPayload && socialPayload.config && socialPayload.config.connections || []
      var rows = saved.map(function (item) {
        var status = live.filter(function (row) { return row.connectionId === item.id })[0]
        return Object.assign({}, item, { connectionId: item.id, status: item.enabled === false ? 'disabled' : 'disconnected' }, status || {})
      })
      live.forEach(function (item) {
        if (!rows.some(function (row) { return row.connectionId === item.connectionId })) rows.push(item)
      })
      return rows.filter(function (item) { return item.platform === platform })
    }

    function socialClearSecret() {
      if (socialFields && socialFields.clientSecret) socialFields.clientSecret.value = ''
    }

    function socialNavigate(screen) {
      if (screen !== 'form') socialClearSecret()
      socialScreen = screen
      renderSocialView()
      var target = screen === 'form' ? socialFields.id : screen === 'detail' ? socialDetailTitle : socialCatalog && socialCatalog.querySelector('button')
      if (target) target.focus()
    }

    function renderSocialCatalog() {
      if (!socialCatalog) return
      clearNode(socialCatalog)
      SOCIAL_PLATFORMS.forEach(function (platform) {
        var rows = socialConnections(platform.id)
        if (platform.id === 'discord' && !rows.length) return
        var online = rows.filter(function (row) { return row.status === 'connected' }).length
        var warning = rows.some(function (row) { return row.status === 'error' || row.status === 'identity_changed' })
        var starting = rows.some(function (row) { return row.status === 'starting' })
        var label = !platform.available ? '暂未接入' : socialLoading ? '读取中' : !socialPayload || socialPayload.configError ? '状态不可用' : !rows.length ? '未配置' : warning ? '需要处理' : starting ? '连接中' : online === rows.length ? '已连接' : online ? '部分连接' : '未连接'
        var card = document.createElement('button')
        card.type = 'button'
        card.className = 'cf-social-card'
        var top = document.createElement('span')
        top.className = 'cf-social-card-top'
        var mark = document.createElement('span')
        mark.className = 'cf-social-mark'
        mark.textContent = platform.mark
        mark.setAttribute('aria-hidden', 'true')
        var status = document.createElement('span')
        status.className = 'cf-social-chip ' + (warning ? 'bad' : online && !socialLoading ? 'ok' : '')
        status.textContent = label
        top.appendChild(mark)
        top.appendChild(status)
        card.appendChild(top)
        var title = document.createElement('strong')
        title.textContent = platform.name
        card.appendChild(title)
        var description = document.createElement('span')
        description.className = 'cf-social-card-description'
        description.textContent = platform.description
        card.appendChild(description)
        var footer = document.createElement('span')
        footer.className = 'cf-social-card-footer'
        footer.textContent = (socialPayload && !socialLoading ? rows.length + ' 条配置 · ' + online + ' 条在线' : '等待连接状态') + '　查看详情 →'
        card.appendChild(footer)
        card.addEventListener('click', function () { socialPlatform = platform.id; socialNavigate('detail') })
        socialCatalog.appendChild(card)
      })
    }
    // 表单只保留连接必需字段：公共标识、平台、接入方式及各平台配置；钉钉密钥只输入不回显，OneBot 保留环境变量引用。
    // 启用状态和接收范围不给开关——保存即可用，私聊/群/频道默认都接收。
    var socialFields = {
      id: $('social-id'),
      platform: $('social-platform'),
      provider: $('social-provider'),
      endpoint: $('social-endpoint'),
      tokenEnv: $('social-token-env'),
      clientId: $('social-client-id'),
      clientSecret: $('social-client-secret'),
      robotCode: $('social-robot-code')
    }
    var socialPayload = null
    var socialEditing = null
    var socialRequest = 0
    var socialBusy = false
    var socialPairCodes = {} // Local display only; never persisted or sent to the model.
    var socialRefreshTimer = null

    function socialStopRefresh() {
      if (socialRefreshTimer !== null) clearInterval(socialRefreshTimer)
      socialRefreshTimer = null
    }

    function socialPageVisible() {
      return !document.hidden
    }

    function socialStartRefresh() {
      socialStopRefresh()
      if (!socialPageVisible()) return
      socialRefreshTimer = setInterval(function () {
        if (!socialPageVisible()) { socialStopRefresh(); return }
        if (!socialBusy && !socialLoading) loadSocial()
      }, 3000)
    }

    function onSocialVisibilityChange() {
      if (document.hidden) socialStopRefresh()
      else socialStartRefresh()
    }
    document.addEventListener('visibilitychange', onSocialVisibilityChange)

    var SOCIAL_STATUS_LABELS = {
      connected: '已连接',
      starting: '连接中',
      disconnected: '未连接',
      error: '出错',
      identity_changed: '待确认新账号'
    }
    var SOCIAL_ERROR_LABELS = {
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
      SOCIAL_BACKPRESSURE: '处理队列已满，稍后再试'
    }

    function socialErrorMessage(error) {
      var code = error && error.message ? String(error.message) : ''
      if (code === 'social-unavailable') return '社交服务还没连上'
      return SOCIAL_ERROR_LABELS[code] || code || '未知错误'
    }

    function socialApi(method, body) {
      if (!endpoint || typeof fetch !== 'function') return Promise.reject(new Error('social-unavailable'))
      var options = {
        method: method,
        headers: body ? { 'content-type': 'application/json' } : {},
        cache: 'no-store'
      }
      if (body) options.body = JSON.stringify(body)
      return fetch(endpoint, options).then(function (response) {
        return response.json().catch(function () { return null }).then(function (payload) {
          if (!response.ok || !payload || payload.ok !== true) {
            var code = payload && typeof payload.error === 'string' ? payload.error : 'HTTP ' + response.status
            throw new Error(code)
          }
          return payload
        })
      })
    }

    function socialConversationLabel(ref) {
      if (!ref) return '未知会话'
      var kind = ref.type === 'direct' ? '私聊' : ref.type === 'group' ? '群' : '频道'
      var id = ref.type === 'channel' ? String(ref.guildId || '') + '/' + String(ref.id || '') : String(ref.id || '')
      return kind + ' · ' + id
    }

    function socialResetForm() {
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

    function socialSelect(index) {
      var connections = socialPayload && socialPayload.config && Array.isArray(socialPayload.config.connections)
        ? socialPayload.config.connections
        : []
      var connection = index >= 0 && index < connections.length ? connections[index] : null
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

    function socialReadForm() {
      var id = socialFields.id ? String(socialFields.id.value || '').trim() : ''
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('连接 ID 只能用字母、数字、下划线和连字符')
      var platform = socialFields.platform ? socialFields.platform.value : 'dingtalk'
      if (platform === 'dingtalk') {
        var clientId = socialFields.clientId ? String(socialFields.clientId.value || '').trim() : ''
        var clientSecret = socialFields.clientSecret ? String(socialFields.clientSecret.value || '') : ''
        var robotCode = socialFields.robotCode ? String(socialFields.robotCode.value || '').trim() : ''
        if (!clientId || clientId.length > 256) throw new Error('请填写有效的 Client ID（AppKey，最多 256 字符）')
        if (!robotCode || robotCode.length > 256) throw new Error('请填写有效的 Robot Code（最多 256 字符，不默认使用 Client ID）')
        var saved = socialPayload && socialPayload.config && socialPayload.config.connections || []
        var previous = typeof socialEditing === 'number' && socialEditing >= 0 ? saved[socialEditing] : null
        var canKeepSecret = previous && previous.platform === 'dingtalk' && previous.clientSecretSet === true && previous.id === id && previous.clientId === clientId && previous.robotCode === robotCode
        if (!clientSecret && !canKeepSecret) throw new Error('请填写 Client Secret；新增、迁移旧配置或更改连接 ID / Client ID / Robot Code 时需重新输入密钥')
        if (clientSecret.length > 8192 || (clientSecret && !clientSecret.trim())) throw new Error('Client Secret 不能全为空白，最多 8192 字符')
        var dingtalk = { id: id, platform: 'dingtalk', provider: 'dingtalk-stream', clientId: clientId, robotCode: robotCode }
        if (clientSecret) dingtalk.clientSecret = clientSecret
        else dingtalk.clientSecretSet = true
        return dingtalk
      }
      if (platform !== 'discord') throw new Error('请选择可用的社交平台')
      var endpoint = socialFields.endpoint ? String(socialFields.endpoint.value || '').trim() : ''
      if (!endpoint) throw new Error('请填写连接地址')
      if (endpoint.length > 2048) throw new Error('连接地址太长')
      var connection = {
        id: id,
        platform: platform,
        provider: socialFields.provider ? socialFields.provider.value : 'onebots-discord',
        endpoint: endpoint
      }
      var tokenEnv = socialFields.tokenEnv ? String(socialFields.tokenEnv.value || '').trim() : ''
      if (tokenEnv) connection.tokenEnv = tokenEnv
      return connection
    }

    function socialSubmit(body, okText) {
      if (socialBusy) return
      socialBusy = true
      renderSocialView()
      socialApi('POST', body).then(function () {
        socialBusy = false
        if (body.action === 'configure') {
          socialClearSecret()
          socialPlatform = socialFields.platform.value
          socialScreen = 'detail'
          socialEditing = null
        }
        toast(okText)
        loadSocial()
      }).catch(function (error) {
        socialBusy = false
        if (socialFormError && socialScreen === 'form') {
          socialFormError.textContent = '保存失败：' + socialErrorMessage(error)
          socialFormError.hidden = false
        }
        toast('操作失败：' + socialErrorMessage(error))
        renderSocialView()
      })
    }

    function socialSaveConfig() {
      if (!socialPayload) { toast('社交状态还没读出来，先点刷新'); return }
      if (socialPayload.configError || !socialPayload.config) { toast('配置读取失败，已阻止覆盖；请先备份并修复配置文件'); return }
      var connection
      try {
        connection = socialReadForm()
      } catch (error) {
        var message = error && error.message ? error.message : '配置不完整'
        if (socialFormError) { socialFormError.textContent = message; socialFormError.hidden = false }
        toast(message)
        return
      }
      // 只编辑成功读取的配置，读取失败不能按空配置覆盖。
      var config = JSON.parse(JSON.stringify(socialPayload.config || { version: 1, connections: [] }))
      config.version = 1
      var connections = Array.isArray(config.connections) ? config.connections.slice() : []
      for (var i = 0; i < connections.length; i += 1) {
        if (i !== socialEditing && connections[i] && connections[i].id === connection.id) {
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
      config.connections = connections
      socialSubmit({ action: 'configure', config: config }, '配置已保存')
    }

    function socialDeleteConnection() {
      if (!socialPayload || !socialPayload.config) return
      if (typeof socialEditing !== 'number' || socialEditing < 0) { toast('先选中一条连接'); return }
      var connections = socialPayload.config.connections || []
      var connection = connections[socialEditing]
      if (!connection) return
      ask('删除连接「' + connection.id + '」？已缓存的消息和身份记录不会被自动清理。').then(function (ok) {
        if (!ok) return
        var config = JSON.parse(JSON.stringify(socialPayload.config))
        config.version = 1
        config.connections = (config.connections || []).filter(function (item) { return !item || item.id !== connection.id })
        socialBusy = true
        socialApi('POST', { action: 'configure', config: config }).then(function () {
          socialBusy = false
          toast('连接已删除')
          socialClearSecret()
          socialEditing = null
          socialScreen = 'detail'
          loadSocial()
        }).catch(function (error) {
          socialBusy = false
          toast('删除失败：' + socialErrorMessage(error))
        })
      })
    }

    function socialView(connectionId, conversation) {
      if (socialBusy) return
      socialBusy = true
      renderSocialView()
      socialApi('POST', { action: 'view', connectionId: connectionId, conversation: conversation }).then(function (payload) {
        socialBusy = false
        var status = payload && payload.result && payload.result.status
        if (status === 'viewed') toast('已投递到对应会话')
        else if (status === 'empty') toast('这里暂时没有待投递消息')
        else if (status === 'busy') toast('当前主会话正在忙，稍后会自动投递')
        else if (status === 'pending') toast('等待当前主会话：请先打开大肥鱼聊天页面，消息将自动投递')
        else toast('投递状态已更新')
        loadSocial()
      }).catch(function (error) {
        socialBusy = false
        toast('投递失败：' + socialErrorMessage(error))
        loadSocial()
      })
    }

    function socialConfirmIdentity(connectionId) {
      var records = socialPayload && Array.isArray(socialPayload.identities) ? socialPayload.identities : []
      var pending = null
      for (var i = 0; i < records.length; i += 1) {
        var row = records[i]
        if (row && row.identity && row.identity.connectionId === connectionId) pending = row.pending || null
      }
      if (!pending) { toast('没有待确认的新账号，先点刷新'); return }
      ask('确认这条连接换成新账号「' + (pending.displayName || pending.protocolUserId) + '」？旧会话和待发消息不会自动迁移。').then(function (ok) {
        if (!ok) return
        socialSubmit({ action: 'confirm_identity', connectionId: connectionId, expectedProtocolUserId: pending.protocolUserId }, '已确认新账号')
      })
    }

    function socialStatusRow(label, value, warning) {
      var row = document.createElement('div')
      var name = document.createElement('span')
      name.textContent = label + '：'
      var detail = document.createElement('b')
      detail.textContent = value
      if (warning) detail.className = 'warn'
      row.appendChild(name)
      row.appendChild(detail)
      return row
    }

    function renderSocialStatus() {
      if (!socialStatusBox) return
      clearNode(socialStatusBox)
      if (!socialPayload) return
      socialStatusBox.appendChild(socialStatusRow('已配置连接', socialConnections(socialPlatform).length + ' 条'))
      var bridge = socialPayload.bridge || {}
      var inboundTotals = { callback: 0, accepted: 0, duplicate: 0, ignored: 0, rejected: 0, reasons: {} }
      var connections = Array.isArray(socialPayload.connections) ? socialPayload.connections : []
      for (var ci = 0; ci < connections.length; ci += 1) {
        var stats = connections[ci] && connections[ci].inbound
        if (!stats) continue
        inboundTotals.callback += Number(stats.callback) || 0
        inboundTotals.accepted += Number(stats.accepted) || 0
        inboundTotals.duplicate += Number(stats.duplicate) || 0
        inboundTotals.ignored += Number(stats.ignored) || 0
        inboundTotals.rejected += Number(stats.rejected) || 0
        var reasons = stats.reasons || {}
        for (var key in reasons) {
          if (Object.prototype.hasOwnProperty.call(reasons, key)) inboundTotals.reasons[key] = (inboundTotals.reasons[key] || 0) + (Number(reasons[key]) || 0)
        }
      }
      if (inboundTotals.callback || inboundTotals.ignored || inboundTotals.rejected) {
        var reasonLabels = { 'identity-mismatch': '身份不匹配', 'non-text': '非文本', 'unsupported-conversation': '会话类型不支持', 'group-not-at': '群聊未@机器人', 'self-message': '机器人自身' }
        var skipped = Object.keys(inboundTotals.reasons).map(function (key) { return (reasonLabels[key] || key) + ' ' + inboundTotals.reasons[key] }).join('、')
        socialStatusBox.appendChild(socialStatusRow('本次运行收信', '回调 ' + inboundTotals.callback + ' 条 · 入库 ' + inboundTotals.accepted + ' · 重复 ' + inboundTotals.duplicate + ' · 忽略 ' + inboundTotals.ignored + ' · 拒绝 ' + inboundTotals.rejected + (skipped ? '（' + skipped + '）' : ''), inboundTotals.rejected > 0))
      } else {
        socialStatusBox.appendChild(socialStatusRow('本次运行收信', '还没有收到平台推送的消息'))
      }
      var ownerAvailable = connections.some(function (row) { return row && row.owner && row.owner.available === true })
      socialStatusBox.appendChild(socialStatusRow('主动发送', ownerAvailable ? '已绑定主人：仅向绑定的钉钉私聊发送' : '未绑定：生成绑定码，并在钉钉私聊发送给机器人', !ownerAvailable))
      socialStatusBox.appendChild(socialStatusRow('消息投递', '主人私聊进入当前主会话；其他发送者与群聊使用独立会话'))
      socialStatusBox.appendChild(socialStatusRow('聊天显示', '只显示消息正文，不添加渠道或发送者标签'))
      socialStatusBox.appendChild(socialStatusRow('回复方式', '鱼鱼的正常回复由后台自动发送，无需额外发送操作'))
      socialStatusBox.appendChild(socialStatusRow('当前主会话', bridge.targetSessionId || '尚未就绪：请先打开大肥鱼聊天页面', !bridge.targetSessionId))
      var reason = typeof bridge.reason === 'string' ? bridge.reason : typeof bridge.lastError === 'string' ? bridge.lastError : typeof bridge.error === 'string' ? bridge.error : ''
      var deliveryStatus = reason ? SOCIAL_ERROR_LABELS[reason] || reason : bridge.available ? (bridge.pending ? '有消息等待投递，稍后自动继续' : '自动投递已就绪') : '等待当前主会话：请先打开大肥鱼聊天页面'
      socialStatusBox.appendChild(socialStatusRow('投递状态', deliveryStatus, !!reason || !bridge.available))
      var replyLabels = { waiting: '等待回复完成', pending: '等待发送', sending: '发送中', sent: '已发送', failed: '发送失败', unknown: '发送结果不确定，请勿重复发送', canceled: '已取消发送' }
      var replies = Array.isArray(bridge.replies) ? bridge.replies : []
      var replyGroups = {}, replyWarning = false
      replies.slice(-10).forEach(function (reply) {
        if (!reply || !replyLabels[reply.status]) return
        var label = replyLabels[reply.status]
        if (reply.errorCode && SOCIAL_ERROR_LABELS[reply.errorCode]) label += ' · ' + SOCIAL_ERROR_LABELS[reply.errorCode]
        replyGroups[label] = (replyGroups[label] || 0) + 1
        if (reply.status === 'failed' || reply.status === 'unknown') replyWarning = true
      })
      var replySummary = Object.keys(replyGroups).map(function (label) { return label + ' ' + replyGroups[label] + ' 条' }).join('；')
      if (replySummary) socialStatusBox.appendChild(socialStatusRow('最近回复（最多 10 条）', replySummary, replyWarning))
      if (socialPayload.configPath) socialStatusBox.appendChild(socialStatusRow('配置文件', socialPayload.configPath))
      if (socialPayload.configError) {
        var error = document.createElement('div')
        error.className = 'cf-social-error'
        error.textContent = '配置错误：' + (SOCIAL_ERROR_LABELS[socialPayload.configError] || socialPayload.configError) + '（原文件已保留，保存已阻止；请先备份并修复此文件）'
        socialStatusBox.appendChild(error)
      }
    }

    function renderSocialNotices() {
      if (!socialNotices) return
      clearNode(socialNotices)
      var connectionIds = socialConnections(socialPlatform).map(function (row) { return row.connectionId })
      var notices = (socialPayload && Array.isArray(socialPayload.notices) ? socialPayload.notices : []).filter(function (notice) { return connectionIds.indexOf(notice.connectionId) >= 0 })
      if (socialUnreadCount) {
        var total = 0
        for (var i = 0; i < notices.length; i += 1) total += Number(notices[i].unreadCount) || 0
        socialUnreadCount.textContent = String(total)
      }
      if (notices.length === 0) {
        var empty = document.createElement('div')
        empty.className = 'cf-social-empty'
        empty.textContent = '还没有收到消息。'
        socialNotices.appendChild(empty)
        return
      }
      notices.forEach(function (notice) {
        var row = document.createElement('div')
        row.className = 'cf-social-row'
        var info = document.createElement('div')
        var title = document.createElement('span')
        title.textContent = socialConversationLabel(notice.conversation)
        info.appendChild(title)
        if (notice.mentionsSelf) {
          var mention = document.createElement('span')
          mention.className = 'cf-social-chip ok'
          mention.textContent = '提到了鱼鱼'
          info.appendChild(mention)
        }
        if (notice.hasGap) {
          var gap = document.createElement('span')
          gap.className = 'cf-social-chip bad'
          gap.textContent = '有消息过期'
          info.appendChild(gap)
        }
        var detail = document.createElement('small')
        detail.textContent = notice.unreadCount + ' 条待投递 · ' + (notice.connectionId || '')
        info.appendChild(detail)
        row.appendChild(info)
        var actions = document.createElement('div')
        actions.className = 'cf-social-actions'
        var view = document.createElement('button')
        view.type = 'button'
        view.className = 'primary-mini'
        view.textContent = '重试投递'
        view.disabled = socialBusy || socialLoading
        view.addEventListener('click', function () { socialView(notice.connectionId, notice.conversation) })
        actions.appendChild(view)
        row.appendChild(actions)
        socialNotices.appendChild(row)
      })
    }

    function renderSocialConnections() {
      if (!socialList) return
      clearNode(socialList)
      var connections = socialConnections(socialPlatform)
      var pendingIds = {}
      var records = socialPayload && Array.isArray(socialPayload.identities) ? socialPayload.identities : []
      for (var r = 0; r < records.length; r += 1) {
        if (records[r] && records[r].pending && records[r].identity) pendingIds[records[r].identity.connectionId] = true
      }
      if (connections.length === 0) {
        var empty = document.createElement('div')
        empty.className = 'cf-social-empty'
        empty.textContent = !socialPlatformInfo().available ? '当前版本尚未接入钉钉驱动，暂不能配置连接。' : socialLoading ? '正在读取已配置连接…' : !socialPayload || socialPayload.configError ? '连接配置读取失败，请刷新重试或检查配置文件。' : '还没有配置 ' + socialPlatformInfo().name + ' 连接。点击「新增连接」开始配置。'
        socialList.appendChild(empty)
        return
      }
      var configConnections = socialPayload && socialPayload.config && Array.isArray(socialPayload.config.connections)
        ? socialPayload.config.connections
        : []
      connections.forEach(function (connection) {
        var row = document.createElement('div')
        row.className = 'cf-social-row'
        var info = document.createElement('div')
        var title = document.createElement('span')
        title.textContent = connection.connectionId + ' · ' + connection.platform + ' / ' + connection.provider
        info.appendChild(title)
        var status = document.createElement('span')
        status.className = 'cf-social-chip ' + (connection.status === 'connected' ? 'ok' : connection.status === 'error' || connection.status === 'identity_changed' ? 'bad' : '')
        status.textContent = SOCIAL_STATUS_LABELS[connection.status] || connection.status || '未启用'
        info.appendChild(status)
        var detail = document.createElement('small')
        var identity = connection.identity
        var reason = SOCIAL_ERROR_LABELS[connection.reason] || connection.reason
        detail.textContent = identity
          ? '身份：' + (identity.displayName || identity.protocolUserId) + (reason ? ' · ' + reason : '')
          : '还没有确认身份' + (reason ? ' · ' + reason : '')
        info.appendChild(detail)
        if (connection.endpoint) info.appendChild(socialStatusRow('连接地址', connection.endpoint))
        if (connection.platform === 'dingtalk') {
          info.appendChild(socialStatusRow('Client ID', connection.clientId || '未设置'))
          info.appendChild(socialStatusRow('Client Secret', connection.clientSecretSet ? '已保存（不回显）' : '需输入密钥'))
          info.appendChild(socialStatusRow('Robot Code', connection.robotCode || '未设置'))
          info.appendChild(socialStatusRow('主人绑定', connection.owner && connection.owner.bound ? '已绑定 · 主人私聊跟随当前主会话' : '未绑定 · 其他人各自使用独立会话'))
          var pairing = socialPairCodes[connection.connectionId]
          if (pairing && pairing.expiresAt > Date.now()) {
            var pairingCode = document.createElement('input')
            pairingCode.type = 'text'; pairingCode.readOnly = true; pairingCode.value = pairing.code
            pairingCode.setAttribute('aria-label', '主人绑定码（请私聊机器人发送，勿转发）')
            pairingCode.addEventListener('click', function () { this.select() })
            info.appendChild(pairingCode)
            info.appendChild(socialStatusRow('绑定操作', '复制上面的完整绑定码，在钉钉私聊机器人发送。10分钟内有效，仅用一次；勿发到群里。'))
          }
          if (connection.connection) {
            var transport = connection.connection
            info.appendChild(socialStatusRow('连接诊断', '连接次数 ' + transport.connects + ' · 最近断开 ' + (SOCIAL_ERROR_LABELS[transport.lastReason] || transport.lastReason || '无')))
            var healthNames = { healthy: 'Pong已确认', 'awaiting-pong': '等待Pong', unverified: '尚未验证', disconnected: '已断开', unmonitored: '未启用检测' }
            info.appendChild(socialStatusRow('心跳检测', (healthNames[transport.health] || '旧版：无主动检测') + ' · Ping ' + (transport.pings || 0) + ' / Pong ' + (transport.pongs || 0) + ' · 超时 ' + (transport.pongTimeouts || 0), transport.health === 'disconnected' || transport.health === 'unmonitored'))
            if (transport.lastPongAt) info.appendChild(socialStatusRow('最近Pong', new Date(transport.lastPongAt).toLocaleTimeString() + ' · 往返 ' + transport.lastPongRttMs + 'ms（仅验证连接，不保证平台已推送消息）'))
          }
        } else {
          info.appendChild(socialStatusRow('凭证引用', connection.tokenEnv || '未设置'))
        }
        row.appendChild(info)
        var actions = document.createElement('div')
        actions.className = 'cf-social-actions'
        if (connection.platform === 'dingtalk') {
          var pair = document.createElement('button')
          pair.type = 'button'; pair.textContent = connection.owner && connection.owner.bound ? '生成改绑码' : '生成绑定码'
          pair.disabled = socialBusy || socialLoading || connection.status !== 'connected'
          pair.addEventListener('click', function () {
            if (socialBusy) return
            socialBusy = true; renderSocialView()
            socialApi('POST', { action: 'pair_owner', connectionId: connection.connectionId }).then(function (payload) {
              socialPairCodes[connection.connectionId] = payload.result
              toast('绑定码已生成，请私聊机器人发送。新码会替换旧码。')
            }).catch(function (error) { toast(error.message || '生成绑定码失败') }).finally(function () {
              socialBusy = false; renderSocialView()
            })
          })
          actions.appendChild(pair)
        }
        if (pendingIds[connection.connectionId]) {
          var confirm = document.createElement('button')
          confirm.type = 'button'
          confirm.textContent = '确认新账号'
          confirm.addEventListener('click', function () { socialConfirmIdentity(connection.connectionId) })
          actions.appendChild(confirm)
        }
        var edit = document.createElement('button')
        edit.type = 'button'
        edit.textContent = '编辑'
        edit.addEventListener('click', function () {
          for (var i = 0; i < configConnections.length; i += 1) {
            if (configConnections[i] && configConnections[i].id === connection.connectionId) { socialSelect(i); return }
          }
          toast('这条连接不在当前配置里')
        })
        actions.appendChild(edit)
        row.appendChild(actions)
        socialList.appendChild(row)
      })
    }

    function renderSocialView() {
      if (socialScreen !== 'form') socialClearSecret()
      var platform = socialPlatformInfo()
      if (socialCatalog) socialCatalog.hidden = socialScreen !== 'catalog'
      if (socialDetail) socialDetail.hidden = socialScreen !== 'detail'
      if (socialForm) socialForm.hidden = socialScreen !== 'form'
      if (socialDetailTitle) socialDetailTitle.textContent = platform.name + ' · 渠道详情'
      if (socialDetailDescription) socialDetailDescription.textContent = platform.description
      var unavailable = socialBusy || socialLoading || !socialPayload || !socialPayload.config || !!socialPayload.configError
      if (socialNew) { socialNew.hidden = !platform.available; socialNew.disabled = unavailable }
      if (socialSave) { socialSave.disabled = unavailable; socialSave.textContent = socialBusy ? '保存中…' : '保存' }
      if (socialDelete) { socialDelete.hidden = !(typeof socialEditing === 'number' && socialEditing >= 0); socialDelete.disabled = unavailable }
      if (socialBack) socialBack.disabled = socialBusy
      if (socialCancel) socialCancel.disabled = socialBusy
      if (socialRefresh) socialRefresh.disabled = socialBusy || socialLoading
      if (socialFields.platform) socialFields.platform.disabled = true
      var isDingtalk = socialPlatform === 'dingtalk'
      if ($('social-onebot-token-field')) $('social-onebot-token-field').hidden = isDingtalk
      if ($('social-onebot-endpoint-field')) $('social-onebot-endpoint-field').hidden = isDingtalk
      if ($('social-dingtalk-fields')) $('social-dingtalk-fields').hidden = !isDingtalk
      if (socialFields.endpoint) socialFields.endpoint.disabled = isDingtalk
      if (socialFields.tokenEnv) socialFields.tokenEnv.disabled = isDingtalk
      ;['clientId', 'clientSecret', 'robotCode'].forEach(function (field) {
        if (socialFields[field]) socialFields[field].disabled = !isDingtalk
      })
      if (socialFields.provider) {
        Array.prototype.forEach.call(socialFields.provider.options, function (option) {
          option.hidden = option.disabled = isDingtalk ? option.value !== 'dingtalk-stream' : option.value !== 'onebots-discord'
        })
      }
      if (socialSummary) socialSummary.textContent = socialLoading ? '正在读取社交连接…' : !socialPayload ? '读取社交状态失败，请刷新重试。' : socialPayload.configError ? '配置读取失败，已阻止修改。进入详情查看原因。' : socialScreen === 'catalog' ? '选择一个渠道，查看连接与配置信息。' : socialScreen === 'form' ? '配置连接 · ' + platform.name : '已配置渠道 · ' + platform.name
      renderSocialCatalog()
      renderSocialStatus()
      renderSocialNotices()
      renderSocialConnections()
    }

    function loadSocial() {
      var request = ++socialRequest
      socialLoading = true
      renderSocialView()
      socialApi('GET').then(function (payload) {
        if (request !== socialRequest) return
        socialPayload = payload
        socialLoading = false
        renderSocialView()
      }).catch(function () {
        if (request !== socialRequest) return
        socialPayload = null
        socialLoading = false
        renderSocialView()
      })
    }

    function renderSocial() {
      socialStartRefresh()
      if (!endpoint || typeof fetch !== 'function') {
        socialPayload = null
        renderSocialView()
        return
      }
      if (socialSummary) socialSummary.textContent = '正在读取社交连接…'
      loadSocial()
    }

    if (socialRefresh) socialRefresh.addEventListener('click', function () { renderSocial() })
    if (socialBack) socialBack.addEventListener('click', function () { socialNavigate('catalog') })
    if (socialCancel) socialCancel.addEventListener('click', function () { socialNavigate('detail') })
    if (socialForm) socialForm.addEventListener('submit', function (event) { event.preventDefault(); socialSaveConfig() })
    if (socialNew) socialNew.addEventListener('click', function () { if (!socialNew.disabled && socialPlatformInfo().available) socialResetForm() })
    if (socialSave) socialSave.addEventListener('click', socialSaveConfig)
    if (socialDelete) socialDelete.addEventListener('click', socialDeleteConnection)
    renderSocial()
  }
}
