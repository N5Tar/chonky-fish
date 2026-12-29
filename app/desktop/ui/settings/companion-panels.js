import { onLocaleChange, t } from '../i18n.js'

// Shared companion settings panels mounted both inside Workbench's unified #workSettings
// (via the allowlisted workCompanionSettings native bridge) and inside Companion's
// fallback dialog when Workbench is disabled (via same-origin HTTP).
// Uses pure DOM construction so it passes strict workbench CSP and security checks.

function el(tag, cls = '', text = '') {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== '') node.textContent = text
  return node
}

function makeSwitch(label, checked, disabled, onChange) {
  const wrap = el('label', 'cf-switch cp-switch-wrap')
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', label)
  input.checked = Boolean(checked)
  input.disabled = Boolean(disabled)
  input.addEventListener('change', () => onChange(input.checked, input))
  const track = el('span', 'cf-switch-track')
  track.append(el('span', 'cf-switch-knob'))
  wrap.append(input, track)
  return { wrap, input }
}

function errorText(result, fallback) {
  const payload = result?.data
  if (typeof payload?.error === 'string') return payload.error
  if (typeof payload?.error?.message === 'string') return payload.error.message
  if (typeof payload?.error?.code === 'string') return `${fallback} (${payload.error.code})`
  if (typeof result?.error === 'string' && result.error) return result.error
  return fallback
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return String(value)
  return date.toLocaleString()
}

function formatBytes(bytes = 0) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${Number(value.toFixed(digits))} ${units[unit]}`
}

export function mountCompanionLocaleCard(container, api, { initialLocale = 'system', onChanged } = {}) {
  if (!container) return { load() {} }
  const group = el('div', 'prefs-group')
  const heading = el('h2', '', t('settings.general.languageHeading'))
  const card = el('label')
  const copy = el('span')
  const title = el('span', '', t('settings.general.languageLabel'))
  const help = el('small', '', t('settings.general.languageHelp'))
  copy.append(title, help)
  const select = document.createElement('select')
  select.id = 'companionSettingsLanguage'
  select.setAttribute('aria-label', t('settings.general.languageLabel'))
  for (const [value, key] of [
    ['system', 'settings.general.language.system'],
    ['zh-CN', 'settings.general.language.zh-CN'],
    ['en', 'settings.general.language.en'],
  ]) {
    const opt = document.createElement('option')
    opt.value = value
    opt.textContent = t(key)
    select.append(opt)
  }
  select.value = initialLocale || 'system'
  const note = el('p', 'cp-error')
  note.hidden = true
  note.setAttribute('role', 'alert')
  card.append(copy, select)
  group.append(heading, card, note)
  container.replaceChildren(group)

  select.addEventListener('change', async () => {
    note.hidden = true
    select.disabled = true
    try {
      const result = await api.http('localeWrite', { locale: select.value })
      if (!result?.ok || result.data?.ok !== true) {
        note.textContent = errorText(result, t('companion.settings.languageSaveFailed'))
        note.hidden = false
        return
      }
      onChanged?.(result.data)
    } catch {
      note.textContent = t('companion.settings.languageSaveFailed')
      note.hidden = false
    } finally {
      select.disabled = false
    }
  })

  onLocaleChange(() => {
    heading.textContent = t('settings.general.languageHeading')
    title.textContent = t('settings.general.languageLabel')
    help.textContent = t('settings.general.languageHelp')
    select.setAttribute('aria-label', t('settings.general.languageLabel'))
    const labels = [t('settings.general.language.system'), t('settings.general.language.zh-CN'), t('settings.general.language.en')]
    Array.from(select.options).forEach((opt, i) => { opt.textContent = labels[i] })
  })

  async function load() {
    try {
      const result = await api.http('localeRead')
      if (result?.ok && result.data?.locale) select.value = result.data.locale
    } catch { /* keep initial value */ }
  }

  return { load }
}

export function mountKeepAwakeCard(container, api, { sleepDescription = '' } = {}) {
  if (!container) return { load() {} }
  const group = el('div', 'prefs-group')
  group.id = 'keepAwakeGroup'
  const heading = el('h2', '', t('companion.settings.desktopRun'))
  const card = el('div', 'cp-card')
  const copy = el('div', 'cp-copy')
  const title = el('strong', '', t('companion.settings.keepAwake'))
  const desc = el('span', '', sleepDescription || t('companion.settings.keepAwakeDesc'))
  copy.append(title, desc)
  const note = el('p', 'cp-error')
  note.hidden = true
  note.setAttribute('role', 'alert')

  let busy = false
  const sw = makeSwitch(t('companion.settings.keepAwake'), false, true, async (checked, input) => {
    if (busy) return
    busy = true
    note.hidden = true
    input.disabled = true
    try {
      const result = await api.http('preferencesWrite', { preventIdleSleep: checked })
      if (!result?.ok || result.data?.ok !== true || !result.data.preferences) {
        input.checked = !checked
        note.textContent = errorText(result, t('companion.settings.keepAwakeFailed'))
        note.hidden = false
      } else {
        input.checked = Boolean(result.data.preferences.preventIdleSleep)
      }
    } catch {
      input.checked = !checked
      note.textContent = t('companion.settings.keepAwakeFailed')
      note.hidden = false
    } finally {
      busy = false
      input.disabled = false
    }
  })
  sw.input.id = 'companionKeepAwake'
  card.append(copy, sw.wrap)
  group.append(heading, card, note)
  container.replaceChildren(group)

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.desktopRun')
    title.textContent = t('companion.settings.keepAwake')
    if (!sleepDescription) desc.textContent = t('companion.settings.keepAwakeDesc')
    sw.input.setAttribute('aria-label', t('companion.settings.keepAwake'))
  })

  async function load() {
    try {
      const result = await api.http('preferencesRead')
      if (result?.ok && result.data?.ok && result.data.preferences) {
        sw.input.checked = Boolean(result.data.preferences.preventIdleSleep)
        sw.input.disabled = false
        note.hidden = true
      } else {
        sw.input.disabled = true
        note.textContent = errorText(result, t('companion.settings.keepAwakeFailed'))
        note.hidden = false
      }
    } catch {
      sw.input.disabled = true
    }
  }

  return { load }
}

const FEATURE_KEYS = [
  ['proactive', 'proactive'],
  ['eventEngine', 'eventEngine'],
  ['diary', 'diary'],
  ['skills', 'skills'],
  ['perception', 'perception'],
  ['memory', 'memory'],
]

export function mountCompanionFeatures(pane, api, { active = {}, readOnly = false, readOnlyReason = '' } = {}) {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const titleWrap = el('div')
  const heading = el('h2', '', t('companion.settings.switchesTitle'))
  const lead = el('small', '', t('companion.settings.switchesLead'))
  titleWrap.append(heading, lead)
  const right = el('div', 'cp-actions')
  right.style.marginTop = '0'
  const pill = el('span', 'cf-pill', t('companion.settings.configLoading'))
  const refresh = el('button', 'cf-btn is-ghost is-sm', t('companion.settings.refresh'))
  refresh.type = 'button'
  right.append(pill, refresh)
  head.append(titleWrap, right)
  const errBox = el('p', 'cp-error')
  errBox.hidden = true
  errBox.setAttribute('role', 'alert')
  const roBox = el('p', 'cp-note')
  roBox.hidden = !readOnly
  roBox.textContent = readOnlyReason || t('companion.shell.readonlyDefault')
  const grid = el('div', 'cp-grid')
  group.append(head, roBox, errBox, grid)
  pane.replaceChildren(group)

  let configState = null
  let revision = null
  let currentActive = active
  let currentReadOnly = Boolean(readOnly)
  let busy = false

  function availableKeys() {
    return FEATURE_KEYS.filter(([, flag]) => Boolean(currentActive[flag]))
  }

  function render() {
    const keys = availableKeys()
    lead.textContent = keys.length ? t('companion.settings.switchesLead') : t('companion.settings.switchesEmpty')
    roBox.hidden = !currentReadOnly
    if (!keys.length) {
      grid.replaceChildren(el('div', 'cp-empty', t('companion.settings.switchesEmpty')))
      return
    }
    const nodes = keys.map(([key]) => {
      const card = el('div', 'cp-card')
      const copy = el('div', 'cp-copy')
      copy.append(
        el('strong', '', t(`companion.settings.switch.${key}.title`)),
        el('span', '', t(`companion.settings.switch.${key}.desc`)),
      )
      const enabled = configState?.[key]?.enabled !== false
      const sw = makeSwitch(t(`companion.settings.switch.${key}.title`), enabled, currentReadOnly || !configState || busy, async (checked, input) => {
        if (currentReadOnly || busy) return
        busy = true
        errBox.hidden = true
        render()
        try {
          const patch = { [key]: { enabled: checked } }
          const result = await api.http('configWrite', patch, revision ? { expectedRevision: revision } : undefined)
          if (!result?.ok || result.data?.ok !== true) {
            errBox.textContent = errorText(result, t('companion.settings.configUnavailable'))
            errBox.hidden = false
            await load()
            return
          }
          configState = result.data.config || configState
          revision = result.data.configRevision || revision
          pill.className = 'cf-pill is-ok'
          pill.textContent = t('companion.settings.configUpdated')
        } catch {
          input.checked = !checked
          errBox.textContent = t('companion.settings.configUnavailable')
          errBox.hidden = false
        } finally {
          busy = false
          render()
        }
      })
      sw.input.dataset.companionSwitch = key
      card.append(copy, sw.wrap)
      return card
    })
    grid.replaceChildren(...nodes)
  }

  async function load() {
    errBox.hidden = true
    pill.className = 'cf-pill'
    pill.textContent = t('companion.settings.configLoading')
    try {
      const result = await api.http('configRead')
      if (!result?.ok || result.data?.ok !== true) {
        configState = null
        pill.className = 'cf-pill is-warn'
        pill.textContent = t('companion.settings.configUnavailable')
        errBox.textContent = errorText(result, t('companion.settings.configUnavailable'))
        errBox.hidden = false
        render()
        return
      }
      configState = result.data.config || {}
      revision = result.data.configRevision || null
      if (result.data.readOnly) currentReadOnly = true
      pill.className = currentReadOnly ? 'cf-pill is-warn' : 'cf-pill is-ok'
      pill.textContent = currentReadOnly ? t('companion.settings.configReadonly') : t('companion.settings.configConnected')
      render()
    } catch {
      configState = null
      pill.className = 'cf-pill is-warn'
      pill.textContent = t('companion.settings.configUnavailable')
      render()
    }
  }

  refresh.addEventListener('click', load)
  onLocaleChange(() => {
    heading.textContent = t('companion.settings.switchesTitle')
    refresh.textContent = t('companion.settings.refresh')
    render()
  })

  function updateContext(next = {}) {
    if (next.active) currentActive = next.active
    if (typeof next.readOnly === 'boolean') currentReadOnly = next.readOnly
    if (next.readOnlyReason) roBox.textContent = next.readOnlyReason
    render()
  }

  render()
  return { load, updateContext }
}

export function mountCompanionVoice(pane, api, { readOnly = false } = {}) {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const heading = el('h2', '', t('companion.settings.tabVoice'))
  const refresh = el('button', 'cf-btn is-ghost is-sm', t('companion.settings.refresh'))
  refresh.type = 'button'
  head.append(heading, refresh)
  const errBox = el('p', 'cp-error')
  errBox.hidden = true
  errBox.setAttribute('role', 'alert')
  const noteBox = el('p', 'cp-note')
  noteBox.hidden = true
  noteBox.setAttribute('role', 'status')
  const content = el('div')
  group.append(head, errBox, noteBox, content)
  pane.replaceChildren(group)

  let settings = null, capabilities = null, draft = null, voices = [], busy = false
  let currentReadOnly = Boolean(readOnly)
  let previewText = '', previewStatus = '', previewBusy = false, previewAbort = null, previewAudio = null, previewToken = 0

  function stopPreview(status = '试听已停止。', { rerender = true } = {}) {
    previewToken += 1
    if (previewAbort) {
      previewAbort.abort()
      previewAbort = null
    }
    if (previewAudio) {
      try { previewAudio.pause() } catch { /* ignore */ }
      previewAudio = null
    }
    previewBusy = false
    if (status) previewStatus = status
    if (rerender && draft) render()
  }

  function validWorkspace(id) {
    return /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(String(id || ''))
  }
  function voiceBinding(tts) {
    return {
      providerId: tts.providerId || 'windows-system-speech',
      modelId: tts.modelId || 'qwen-audio-3.1-tts-flash',
      region: tts.region || 'cn-beijing',
      workspaceId: tts.workspaceId || '',
      credentialRef: tts.providerId === 'aliyun-qwen-tts' ? 'DASHSCOPE_API_KEY' : null,
    }
  }
  async function loadCatalog() {
    if (!draft) return
    if (draft.providerId === 'aliyun-qwen-tts') {
      try {
        const binding = voiceBinding(draft)
        if (!validWorkspace(draft.workspaceId)) binding.workspaceId = ''
        const res = await api.http('voicePreview', { action: 'catalog', binding })
        if (res?.ok && res.data?.ok && Array.isArray(res.data.data?.voices)) {
          voices = res.data.data.voices
          render()
          return
        }
      } catch { /* fallback to capabilities */ }
    }
    voices = Array.isArray(capabilities?.synthesis?.voices) ? capabilities.synthesis.voices : []
    render()
  }
  function render() {
    if (!draft) {
      content.replaceChildren(el('div', 'cp-empty', '正在读取语音设置…'))
      return
    }
    const aliyun = draft.providerId === 'aliyun-qwen-tts'
    const banner = el('div', 'cp-voice-banner')
    const bCopy = el('div')
    bCopy.append(
      el('strong', '', '当前语音服务：' + (settings?.tts?.providerId === 'aliyun-qwen-tts' ? '阿里云百炼' : '本机系统语音')),
      el('small', '', settings?.tts?.providerId === 'aliyun-qwen-tts' ? `${settings.tts.modelId || ''} · ${settings.tts.region || ''}` : '本机系统合成'),
    )
    const credReady = Boolean(settings?.credentialConfigured || capabilities?.synthesis?.credentialConfigured)
    const pill = el('span', 'cf-pill ' + (credReady ? 'is-ok' : 'is-warn'),
      settings?.tts?.providerId === 'aliyun-qwen-tts' ? (credReady ? '语音服务已连接' : '凭证未配置') : '本地备选')
    banner.append(bCopy, pill)

    const cols = el('div', 'cp-voice-cols')
    const left = el('div', 'cp-stack')
    left.append(el('h3', '', '提供方预设'))
    const pGrid = el('div', 'cp-provider-grid')
    for (const [id, name, desc] of [
      ['aliyun-qwen-tts', '阿里云百炼', '支持边生成边播放。'],
      ['windows-system-speech', '本机系统语音', 'Windows 客户端可用，其他平台作备选。'],
    ]) {
      const btn = el('button', 'cp-provider-btn' + (draft.providerId === id ? ' is-selected' : ''))
      btn.type = 'button'
      btn.disabled = currentReadOnly || busy
      btn.append(el('strong', '', name), el('span', '', desc))
      btn.addEventListener('click', () => {
        if (currentReadOnly || draft.providerId === id) return
        draft.providerId = id
        draft.voiceId = null
        draft.credentialRef = id === 'aliyun-qwen-tts' ? 'DASHSCOPE_API_KEY' : null
        render()
        loadCatalog()
      })
      pGrid.append(btn)
    }
    left.append(pGrid)

    if (aliyun) {
      const modelWrap = el('label', 'cp-field')
      modelWrap.append(el('span', '', '云端音色模型'))
      const modelSel = document.createElement('select')
      modelSel.className = 'cf-select'
      modelSel.disabled = currentReadOnly || busy
      for (const [v, label] of [
        ['qwen-audio-3.1-tts-flash', '轻快自然（qwen-audio-3.1-tts-flash）'],
        ['qwen-audio-3.1-tts-plus', '细腻表现（qwen-audio-3.1-tts-plus）'],
      ]) {
        const o = document.createElement('option')
        o.value = v
        o.textContent = label
        modelSel.append(o)
      }
      modelSel.value = draft.modelId || 'qwen-audio-3.1-tts-flash'
      modelSel.addEventListener('change', () => { draft.modelId = modelSel.value; draft.voiceId = null; loadCatalog() })
      modelWrap.append(modelSel)

      const regionWrap = el('label', 'cp-field')
      regionWrap.append(el('span', '', '服务区域'))
      const regionSel = document.createElement('select')
      regionSel.className = 'cf-select'
      regionSel.disabled = currentReadOnly || busy
      for (const [v, label] of [['cn-beijing', '中国（北京）'], ['ap-southeast-1', '新加坡']]) {
        const o = document.createElement('option')
        o.value = v
        o.textContent = label
        regionSel.append(o)
      }
      regionSel.value = draft.region || 'cn-beijing'
      regionSel.addEventListener('change', () => { draft.region = regionSel.value; draft.voiceId = null; loadCatalog() })
      regionWrap.append(regionSel)

      const wsWrap = el('label', 'cp-field')
      wsWrap.append(el('span', '', '阿里云业务空间 ID'))
      const wsInput = document.createElement('input')
      wsInput.className = 'cf-input'
      wsInput.maxLength = 128
      wsInput.value = draft.workspaceId || ''
      wsInput.placeholder = '例如：llm-xxxxxx'
      wsInput.disabled = currentReadOnly || busy
      wsInput.addEventListener('input', () => { draft.workspaceId = wsInput.value.trim() })
      wsWrap.append(wsInput, el('small', '', '凭证由 Host 环境提供（DASHSCOPE_API_KEY），请勿在此输入密钥。'))
      left.append(modelWrap, regionWrap, wsWrap)
    }

    const rateWrap = el('label', 'cp-field')
    const rateVal = Number.isInteger(draft.rate) ? draft.rate : 0
    const rateLabel = el('span', '', `语速（${rateVal}）`)
    const rateInput = document.createElement('input')
    rateInput.type = 'range'
    rateInput.className = 'cf-range'
    rateInput.min = '-10'
    rateInput.max = '10'
    rateInput.step = '1'
    rateInput.value = String(rateVal)
    rateInput.disabled = currentReadOnly || busy
    rateInput.addEventListener('input', () => {
      draft.rate = Number(rateInput.value)
      rateLabel.textContent = `语速（${draft.rate}）`
    })
    rateWrap.append(rateLabel, rateInput)
    left.append(rateWrap)

    const right = el('div', 'cp-stack')
    right.append(el('h3', '', '音色'))
    const voiceWrap = el('label', 'cp-field')
    voiceWrap.append(el('span', '', '音色 ID'))
    const voiceInput = document.createElement('input')
    voiceInput.className = 'cf-input'
    voiceInput.maxLength = 200
    voiceInput.value = draft.voiceId || ''
    voiceInput.disabled = currentReadOnly || busy
    voiceInput.addEventListener('input', () => { draft.voiceId = voiceInput.value.trim() || null })
    voiceWrap.append(voiceInput)
    right.append(voiceWrap)

    const catalogBox = el('div', 'cp-catalog')
    if (!voices.length) {
      catalogBox.append(el('div', 'cp-empty', '暂无可选音色（可直接输入音色 ID）。'))
    } else {
      for (const v of voices) {
        const id = v.voiceId || v.id || ''
        const chosen = Boolean(id && id === draft.voiceId)
        const row = el('div', 'cp-voice-row' + (chosen ? ' is-chosen' : ''))
        const info = el('div', 'cp-copy')
        info.append(el('strong', '', v.name || v.label || id), el('span', '', v.description || id))
        const pickBtn = el('button', 'cf-btn is-ghost is-sm', chosen ? '已选用' : '选用')
        pickBtn.type = 'button'
        pickBtn.disabled = currentReadOnly || chosen || busy
        pickBtn.addEventListener('click', () => { draft.voiceId = id; render() })
        row.append(info, pickBtn)
        catalogBox.append(row)
      }
    }
    right.append(catalogBox)

    const previewBox = el('label', 'cp-field')
    previewBox.dataset.companionVoicePreview = 'box'
    previewBox.append(el('span', '', '试听内容'))
    const previewInput = document.createElement('textarea')
    previewInput.className = 'cf-textarea cp-textarea'
    previewInput.maxLength = 120
    previewInput.rows = 2
    previewInput.placeholder = '输入一小段文字试听当前音色'
    previewInput.setAttribute('aria-label', '试听内容')
    previewInput.dataset.companionVoicePreview = 'text'
    previewInput.value = previewText
    previewInput.disabled = currentReadOnly || busy || !api.voiceSynthesize
    previewInput.addEventListener('input', () => { previewText = previewInput.value })
    const previewRow = el('div', 'cp-actions')
    previewRow.style.marginTop = '4px'
    const previewBtn = el('button', 'cf-btn is-ghost is-sm', previewBusy ? '停止试听' : '生成试听')
    previewBtn.type = 'button'
    previewBtn.dataset.companionVoicePreview = 'button'
    previewBtn.disabled = (!previewBusy && (currentReadOnly || busy || !api.voiceSynthesize))
    const statusText = previewStatus || (currentReadOnly ? '只读模式下已停用试听。' : (api.voiceSynthesize ? '仅在点击后生成试听。' : '当前环境暂不支持语音试听。'))
    const previewHint = el('small', '', statusText)
    previewHint.dataset.companionVoicePreview = 'status'
    previewHint.setAttribute('role', 'status')
    previewBtn.addEventListener('click', async () => {
      if (previewBusy) {
        stopPreview('试听已停止。')
        return
      }
      if (currentReadOnly || busy || !draft || !api.voiceSynthesize) return
      const text = previewText.trim()
      if (!text) {
        previewStatus = '请先输入试听文字。'
        render()
        return
      }
      if (!draft.voiceId && draft.providerId === 'aliyun-qwen-tts') {
        previewStatus = '请先选择或输入音色 ID。'
        render()
        return
      }
      const token = ++previewToken
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      previewAbort = controller
      previewBusy = true
      previewStatus = '正在请求试听…'
      render()
      try {
        const res = await api.voiceSynthesize({
          action: 'synthesize',
          binding: voiceBinding(draft),
          operationId: 'preview-' + Date.now(),
          text,
          voiceId: draft.voiceId || '',
          rate: Number.isInteger(draft.rate) ? draft.rate : 0,
        }, controller?.signal)
        if (token !== previewToken) return
        if (!res?.ok) {
          previewStatus = errorText(res, res?.error ? `试听失败：${res.error}` : '试听暂不可用。')
          previewBusy = false
          previewAbort = null
          render()
          return
        }
        if (res.wavBase64) {
          const audio = new Audio('data:audio/wav;base64,' + res.wavBase64)
          previewAudio = audio
          audio.onended = () => {
            if (token !== previewToken) return
            previewAudio = null
            previewBusy = false
            previewStatus = '试听播放完成。'
            render()
          }
          audio.onerror = () => {
            if (token !== previewToken) return
            previewAudio = null
            previewBusy = false
            previewStatus = '试听音频播放失败。'
            render()
          }
          previewStatus = '正在播放试听…'
          render()
          await audio.play().catch(() => {
            if (token !== previewToken) return
            previewAudio = null
            previewBusy = false
            previewStatus = '已生成试听音频，但浏览器阻止自动播放。'
            render()
          })
          return
        }
        previewBusy = false
        previewStatus = res.error ? `试听失败：${res.error}` : '试听请求已完成。'
      } catch (error) {
        if (token !== previewToken) return
        previewBusy = false
        if (error?.name !== 'AbortError') previewStatus = '试听暂不可用。'
      } finally {
        if (token === previewToken) previewAbort = null
        if (token === previewToken && !previewAudio) render()
      }
    })
    previewRow.append(previewBtn, previewHint)
    previewBox.append(previewInput, previewRow)
    right.append(previewBox)

    const actions = el('div', 'cp-actions')
    const saveBtn = el('button', 'cf-btn is-primary is-sm', '保存语音设置')
    saveBtn.type = 'button'
    saveBtn.disabled = currentReadOnly || busy
    saveBtn.addEventListener('click', async () => {
      if (currentReadOnly || busy) return
      errBox.hidden = true
      noteBox.hidden = true
      if (draft.providerId === 'aliyun-qwen-tts' && !validWorkspace(draft.workspaceId)) {
        errBox.textContent = '请输入有效的业务空间 ID（3–128 位字母、数字、下划线或连字符）。'
        errBox.hidden = false
        return
      }
      busy = true
      render()
      try {
        const payload = { ...draft, credentialRef: draft.providerId === 'aliyun-qwen-tts' ? 'DASHSCOPE_API_KEY' : null }
        const res = await api.http('voiceSettingsWrite', { tts: payload })
        if (!res?.ok || res.data?.ok !== true || !res.data.data) {
          errBox.textContent = errorText(res, '保存语音设置失败')
          errBox.hidden = false
        } else {
          settings = res.data.data
          draft = { ...(res.data.data.tts || payload) }
          noteBox.textContent = '语音设置已保存。'
          noteBox.hidden = false
        }
      } catch {
        errBox.textContent = '保存语音设置失败，请重试。'
        errBox.hidden = false
      } finally {
        busy = false
        render()
      }
    })
    actions.append(saveBtn)
    cols.append(left, right)
    content.replaceChildren(banner, cols, actions)
  }

  async function load() {
    errBox.hidden = true
    noteBox.hidden = true
    content.replaceChildren(el('div', 'cp-empty', '正在读取语音设置…'))
    try {
      const [sRes, cRes] = await Promise.all([
        api.http('voiceSettingsRead'),
        api.http('voiceCapabilities').catch(() => null),
      ])
      if (!sRes?.ok || sRes.data?.ok !== true || !sRes.data.data) {
        errBox.textContent = errorText(sRes, '语音设置暂不可用')
        errBox.hidden = false
        content.replaceChildren()
        return
      }
      settings = sRes.data.data
      capabilities = cRes?.ok && cRes.data?.ok ? cRes.data : null
      draft = {
        providerId: 'windows-system-speech', voiceId: null, rate: 0,
        credentialRef: null, region: 'cn-beijing', workspaceId: '', modelId: 'qwen-audio-3.1-tts-flash',
        ...(sRes.data.data.tts || {}),
      }
      render()
      await loadCatalog()
    } catch {
      errBox.textContent = '无法读取语音设置接口。'
      errBox.hidden = false
      content.replaceChildren()
    }
  }

  refresh.addEventListener('click', load)
  onLocaleChange(() => {
    heading.textContent = t('companion.settings.tabVoice')
    refresh.textContent = t('companion.settings.refresh')
  })
  function updateContext(next = {}) {
    if (typeof next.readOnly === 'boolean') {
      currentReadOnly = next.readOnly
      if (currentReadOnly) stopPreview('只读模式下已停用试听。', { rerender: false })
    }
    if (draft) render()
  }

  return { load, updateContext, stopPreview: () => stopPreview('', { rerender: false }) }
}

const WEEK_DAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const REC_LABELS = { once: '单次', daily: '每天', weekly: '每周' }

export function mountCompanionSchedule(pane, api) {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const heading = el('h2', '', t('companion.settings.tabSchedule'))
  const refresh = el('button', 'cf-btn is-ghost is-sm', t('companion.settings.refresh'))
  refresh.type = 'button'
  head.append(heading, refresh)
  const errBox = el('p', 'cp-error')
  errBox.hidden = true
  errBox.setAttribute('role', 'alert')
  const listWrap = el('div')
  group.append(head, errBox, listWrap)
  pane.replaceChildren(group)

  async function load() {
    errBox.hidden = true
    try {
      const res = await api.http('scheduleRead')
      if (!res?.ok || res.data?.ok !== true) {
        errBox.textContent = errorText(res, '日程暂不可用')
        errBox.hidden = false
        listWrap.replaceChildren()
        return
      }
      const items = Array.isArray(res.data.items) ? res.data.items : []
      const tzDefault = res.data.timezoneDefault || 'Asia/Shanghai'
      if (!items.length) {
        const empty = el('div', 'cp-empty')
        empty.append(el('strong', '', '还没有日程'), el('span', '', '可以跟鱼鱼说想让它什么时候提醒你。'))
        listWrap.replaceChildren(empty)
        return
      }
      const ul = el('ul', 'cp-schedule-list')
      for (const item of items) {
        const li = el('li', 'cp-schedule-item')
        const top = el('div', 'cp-schedule-top')
        const enabled = item.enabled === true
        top.append(
          el('strong', '', item.title || item.id || ''),
          el('span', 'cf-pill ' + (enabled ? 'is-ok' : ''), enabled ? '开启' : '关闭'),
        )
        const meta = el('div', 'cp-schedule-meta')
        const rec = REC_LABELS[item.recurrence] || item.recurrence || '—'
        const at = item.recurrence === 'once' ? formatTime(item.at) : (item.at || '—')
        const days = item.recurrence === 'weekly' && Array.isArray(item.daysOfWeek)
          ? item.daysOfWeek.map(d => WEEK_DAYS[d] || `周${d}`).join('、') : '—'
        for (const [label, value] of [
          ['重复方式与时间', `${rec} · ${at}（${item.timezone || tzDefault}）`],
          ['星期', days],
          ['下次触发', formatTime(item.nextFireAt)],
          ['上次触发', formatTime(item.lastFiredAt)],
        ]) {
          const cell = el('div')
          cell.append(el('span', '', label), el('strong', '', value))
          meta.append(cell)
        }
        li.append(top, meta)
        if (item.prompt) li.append(el('div', 'cp-schedule-prompt', `提示词：${item.prompt}`))
        ul.append(li)
      }
      listWrap.replaceChildren(ul)
    } catch {
      errBox.textContent = '无法连接日程接口。'
      errBox.hidden = false
      listWrap.replaceChildren()
    }
  }

  refresh.addEventListener('click', load)
  onLocaleChange(() => {
    heading.textContent = t('companion.settings.tabSchedule')
    refresh.textContent = t('companion.settings.refresh')
  })

  return { load }
}

const WARNING_TEXT = {
  'custom-profile-path-not-included': '自定义资料目录未包含',
  'browser-profile-excluded': '浏览器运行资料未包含',
  'autonomous-actions-disabled-on-import': '导入后不会自动启用主动行为',
}

export function mountCompanionTransfer(pane, api, { readOnly = false } = {}) {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const heading = el('h2', '', t('companion.settings.tabTransfer'))
  const statusNote = el('span', 'cf-pill', '未查询')
  head.append(heading, statusNote)
  const errBox = el('p', 'cp-error')
  errBox.hidden = true
  errBox.setAttribute('role', 'alert')
  const okBox = el('p', 'cp-note')
  okBox.hidden = true
  okBox.setAttribute('role', 'status')
  const actions = el('div', 'cp-actions')
  const statusBtn = el('button', 'cf-btn is-ghost is-sm', '查看状态')
  const exportBtn = el('button', 'cf-btn is-ghost is-sm', '导出资料包')
  const importBtn = el('button', 'cf-btn is-primary is-sm', '导入资料包')
  statusBtn.type = exportBtn.type = importBtn.type = 'button'
  actions.append(statusBtn, exportBtn, importBtn)
  const previewWrap = el('div')
  group.append(head, errBox, okBox, actions, previewWrap)
  pane.replaceChildren(group)

  let busy = false, exportId = null, importId = null, preview = null, currentReadOnly = Boolean(readOnly)

  function setMsg(text, isErr = false) {
    errBox.hidden = !isErr || !text
    okBox.hidden = isErr || !text
    if (isErr) errBox.textContent = text || ''
    else okBox.textContent = text || ''
  }

  function render() {
    statusBtn.disabled = busy
    exportBtn.disabled = currentReadOnly || busy
    importBtn.disabled = currentReadOnly || busy
    if (!preview) {
      previewWrap.replaceChildren()
      return
    }
    const card = el('div', 'cp-transfer-card')
    card.append(
      el('strong', '', exportId ? '导出包已就绪' : '导入检查完成，请确认替换'),
      el('small', '', `${preview.bytes ?? '—'} 字节`),
    )
    const chips = el('div', 'cp-chips')
    for (const [k, v] of Object.entries(preview.sections || {})) {
      chips.append(el('span', 'cf-pill', `${k}：${v} 项`))
    }
    card.append(chips)
    const warnings = Array.isArray(preview.warnings) ? preview.warnings : []
    if (warnings.length) {
      card.append(el('small', '', warnings.map(w => WARNING_TEXT[w] || w).join(' · ')))
    }
    const row = el('div', 'cp-actions')
    if (exportId && api.migrationDownload) {
      const dl = el('button', 'cf-btn is-primary is-sm', '下载资料包')
      dl.type = 'button'
      dl.disabled = busy
      dl.addEventListener('click', async () => {
        try {
          await api.migrationDownload(exportId)
          setMsg('已保存 chonkyfish.fishpack')
        } catch { setMsg('下载资料包失败，请重试。', true) }
      })
      row.append(dl)
    }
    if (importId) {
      const commit = el('button', 'cf-btn is-primary is-sm', '确认替换')
      commit.type = 'button'
      commit.disabled = currentReadOnly || busy
      commit.addEventListener('click', async () => {
        if (currentReadOnly || busy || !importId) return
        busy = true
        render()
        try {
          const res = await api.http('migrationCommit', { id: importId })
          if (!res?.ok || res.data?.ok !== true) {
            setMsg(errorText(res, '确认替换失败。'), true)
          } else {
            importId = null
            preview = null
            setMsg('资料已恢复。' + (res.data.data?.restartRequired ? ' 部分偏好需要重启后生效。' : ''))
          }
        } catch { setMsg('确认替换失败。', true) }
        finally { busy = false; render() }
      })
      const cancel = el('button', 'cf-btn is-ghost is-sm', '取消')
      cancel.type = 'button'
      cancel.addEventListener('click', async () => {
        const id = importId
        importId = null
        preview = null
        render()
        if (id) await api.http('migrationCancel', { id }).catch(() => {})
        load()
      })
      row.append(commit, cancel)
    }
    card.append(row)
    previewWrap.replaceChildren(card)
  }

  async function load() {
    if (currentReadOnly) {
      statusNote.textContent = t('companion.settings.configReadonly')
      statusNote.className = 'cf-pill is-warn'
      render()
      return
    }
    try {
      const res = await api.http('migrationStatus')
      if (!res?.ok || res.data?.ok !== true) {
        statusNote.textContent = '暂不可用'
        statusNote.className = 'cf-pill is-warn'
      } else {
        const d = res.data.data || {}
        statusNote.textContent = d.busy ? '执行中…' : (d.state || '就绪')
        statusNote.className = 'cf-pill is-ok'
      }
    } catch {
      statusNote.textContent = '无法连接'
      statusNote.className = 'cf-pill is-warn'
    }
    render()
  }

  statusBtn.addEventListener('click', load)
  exportBtn.addEventListener('click', async () => {
    if (currentReadOnly || busy) return
    busy = true
    exportId = importId = preview = null
    render()
    setMsg('正在准备导出资料…')
    try {
      const res = await api.http('migrationExport', {})
      if (!res?.ok || res.data?.ok !== true || !res.data.data) {
        setMsg(errorText(res, '导出失败。'), true)
      } else {
        exportId = res.data.data.exportId
        preview = res.data.data
        setMsg('导出资料包已生成，请点击「下载资料包」。')
      }
    } catch { setMsg('导出失败。', true) }
    finally { busy = false; render() }
  })
  importBtn.addEventListener('click', async () => {
    if (currentReadOnly || busy || !api.migrationInspectPick) return
    busy = true
    render()
    try {
      const res = await api.migrationInspectPick()
      if (!res || res.cancelled) return
      if (!res.ok || res.data?.ok !== true || !res.data.data) {
        setMsg(errorText(res, '导入检查失败。'), true)
      } else {
        exportId = null
        importId = res.data.data.importId
        preview = res.data.data
        setMsg('检查完成，请确认要替换当前资料。')
      }
    } catch { setMsg('导入检查失败。', true) }
    finally { busy = false; render() }
  })

  onLocaleChange(() => { heading.textContent = t('companion.settings.tabTransfer') })
  function updateContext(next = {}) {
    if (typeof next.readOnly === 'boolean') currentReadOnly = next.readOnly
    render()
  }
  render()
  return { load, updateContext }
}

export function mountCompanionStorage(pane, api) {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const copy = el('div')
  const heading = el('h2', '', t('settings.storage.title'))
  const desc = el('small', '', t('settings.storage.description'))
  copy.append(heading, desc)
  const actions = el('div', 'cp-actions')
  actions.style.marginTop = '0'
  const refresh = el('button', 'cf-btn is-ghost is-sm', t('settings.storage.recalculate'))
  const clean = el('button', 'cf-btn is-primary is-sm', t('settings.storage.cleanCache'))
  refresh.type = clean.type = 'button'
  clean.disabled = true
  actions.append(refresh, clean)
  head.append(copy, actions)
  const errBox = el('p', 'cp-error')
  errBox.hidden = true
  const noteBox = el('p', 'cp-note')
  noteBox.hidden = true
  const total = el('div', 'cp-storage-total', '—')
  const bar = el('div', 'cp-storage-bar')
  const list = el('div', 'cp-storage-list')
  group.append(head, errBox, noteBox, total, bar, list)
  pane.replaceChildren(group)

  function render(report) {
    if (!report) return
    total.textContent = formatBytes(report.totalBytes || 0)
    const reclaimable = report.reclaimableBytes || 0
    clean.disabled = reclaimable <= 0
    clean.textContent = reclaimable > 0
      ? t('settings.storage.cleanCacheWithSize', { size: formatBytes(reclaimable) })
      : t('settings.storage.cleanCache')
    const segs = (report.segments || []).map(seg => {
      const div = el('div', 'cp-storage-seg')
      div.style.width = `${Math.max(2, seg.percent || 0)}%`
      div.style.background = seg.color || 'var(--cf-accent)'
      return div
    })
    bar.replaceChildren(...segs)
    const rows = (report.categories || []).map(cat => {
      const row = el('div', 'cp-storage-row')
      const left = el('div', 'cp-storage-left')
      const dot = el('span', 'cp-storage-dot')
      dot.style.background = cat.color || 'var(--cf-accent)'
      const meta = el('div', 'cp-copy')
      meta.append(
        el('strong', '', t(`settings.storage.cat.${cat.id}.title`)),
        el('span', '', t(`settings.storage.cat.${cat.id}.desc`)),
      )
      left.append(dot, meta)
      row.append(left, el('span', 'cp-storage-size', formatBytes(cat.bytes || 0)))
      return row
    })
    list.replaceChildren(...rows)
  }

  async function scan(force = false) {
    errBox.hidden = true
    noteBox.hidden = true
    try {
      const res = await api.http(force ? 'storageRefresh' : 'storageRead')
      if (!res?.ok || res.data?.ok !== true) {
        errBox.textContent = errorText(res, t('settings.storage.scanFailed'))
        errBox.hidden = false
        return
      }
      render(res.data.report)
    } catch {
      errBox.textContent = t('settings.storage.scanFailed')
      errBox.hidden = false
    }
  }

  refresh.addEventListener('click', () => scan(true))
  clean.addEventListener('click', async () => {
    clean.disabled = true
    errBox.hidden = true
    noteBox.hidden = true
    try {
      const res = await api.http('storageAction', { action: 'clearCache' })
      if (!res?.ok || res.data?.ok !== true) {
        errBox.textContent = errorText(res, t('settings.storage.cleanFailed'))
        errBox.hidden = false
        return
      }
      if (res.data.report) render(res.data.report)
      noteBox.textContent = res.data.removedCount > 0
        ? t('settings.storage.cleaned', { size: formatBytes(res.data.freedBytes), count: res.data.removedCount })
        : t('settings.storage.nothingToClean')
      noteBox.hidden = false
    } catch {
      errBox.textContent = t('settings.storage.cleanFailed')
      errBox.hidden = false
    }
  })

  onLocaleChange(() => {
    heading.textContent = t('settings.storage.title')
    desc.textContent = t('settings.storage.description')
    refresh.textContent = t('settings.storage.recalculate')
  })
  return { load: () => scan(false) }
}
