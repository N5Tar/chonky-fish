import { onLocaleChange, t } from '../i18n.js'
import { AGENT_AVATAR_IDS, normalizeAgentAvatarId } from './algorithms/agent-persona.js'
import { element } from './timeline.js'

const BUILTIN = new Set(['coding', 'ui', 'review', 'fast'])
const PROVIDERS = { codex: 'Codex', agy: 'Antigravity', cursor: 'Cursor', grok: 'Grok', dsh: 'DeepSeek' }
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh']
const agentRoleLimits = globalThis.__AGENT_ROLES_LIMITS__

const SVG_NS = 'http://www.w3.org/2000/svg'

const ROLE_ICONS = {
  coding: [['path', { d: 'm8 9-4 3 4 3m8-6 4 3-4 3m-5 4 2-14' }]],
  ui: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 3a9 9 0 0 0 0 18 2.5 2.5 0 0 0 2.5-2.5c0-.6-.2-1.1-.6-1.5a1.5 1.5 0 0 1 1.1-2.5H17a4 4 0 0 0 4-4' }],
    ['circle', { cx: '8.5', cy: '10', r: '1' }],
    ['circle', { cx: '12', cy: '7.5', r: '1' }],
    ['circle', { cx: '15.5', cy: '10', r: '1' }],
  ],
  review: [
    ['path', { d: 'M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6Z' }],
    ['path', { d: 'm9.5 12 1.8 1.8 3.5-3.6' }],
  ],
  fast: [['path', { d: 'M13 2 4 14h7l-1 8 9-12h-7Z' }]],
  custom: [
    ['rect', { x: '4', y: '6', width: '16', height: '12', rx: '3' }],
    ['path', { d: 'M9 11h.01M15 11h.01M9.5 15h5M12 2v4' }],
  ],
}

const GLYPH_ICONS = {
  reset: [['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  warn: [['path', { d: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }]],
  auto: [
    ['path', { d: 'M12 3.5 13.9 9.1 19.5 11l-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9Z' }],
    ['path', { d: 'M19 3.5v3M17.5 5h3' }],
  ],
  check: [['path', { d: 'm5.5 12.5 4.2 4.2L18.5 8' }]],
}

function svgIcon(shapes, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
    svg.append(node)
  }
  return svg
}

function providerLogo(driver) {
  if (!driver) return null
  const tpl = document.getElementById('sidebar-' + driver)?.content
  if (!tpl) return null
  const wrap = element('span', '', 'ar-provider-logo')
  wrap.setAttribute('aria-hidden', 'true')
  wrap.append(tpl.cloneNode(true))
  return wrap
}

export function mountAgentRolesSettings(root, workspace) {
  let snapshot = {
    roles: [],
    providers: [],
    maxRoles: agentRoleLimits.maxRoles,
    maxConcurrent: agentRoleLimits.maxConcurrent,
    minConcurrent: agentRoleLimits.minConcurrent,
    maxConcurrentLimit: agentRoleLimits.maxConcurrent,
  }
  let selectedId = ''
  let pending = false
  let concurrencyPending = false
  let pendingMaxConcurrent = null
  let error = ''
  let concurrencyError = null
  let confirmReset = false
  let focusTitleNext = false
  let dropdowns = []
  let liveControls = null
  let avatarKeyNav = null
  let disposed = false

  function handleAvatarKeyDown(event) {
    if (disposed || pending || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const nav = avatarKeyNav
    if (!nav || !nav.picker.isConnected) return
    const optionBtn = event.target?.closest?.('.ar-avatar-option')
    if (!optionBtn || optionBtn.disabled || !nav.picker.contains(optionBtn)) return
    nav.onKey(event, optionBtn)
  }
  // Settings shell captures document keydown and calls stopImmediatePropagation().
  // Handle picker arrow/activation keys on window capture phase so keyboard radio nav works.
  window.addEventListener('keydown', handleAvatarKeyDown, true)

  const providerName = provider => provider?.name || PROVIDERS[provider?.driver] || provider?.driver || provider?.id || ''

  function concurrencyBounds(data) {
    const minConcurrent = Number.isSafeInteger(data?.minConcurrent) && data.minConcurrent >= 1
      ? data.minConcurrent
      : agentRoleLimits.minConcurrent
    const maxConcurrentLimit = Number.isSafeInteger(data?.maxConcurrentLimit) && data.maxConcurrentLimit >= minConcurrent
      ? data.maxConcurrentLimit
      : Math.max(minConcurrent, agentRoleLimits.maxConcurrent)
    const maxConcurrent = Number.isSafeInteger(data?.maxConcurrent)
      ? Math.min(maxConcurrentLimit, Math.max(minConcurrent, data.maxConcurrent))
      : maxConcurrentLimit
    return { minConcurrent, maxConcurrentLimit, maxConcurrent }
  }

  function applySnapshot(result) {
    snapshot = { ...result, ...concurrencyBounds(result) }
  }

  function syncConcurrencyOptions(select) {
    const min = snapshot.minConcurrent
    const max = snapshot.maxConcurrentLimit
    const count = max - min + 1
    if (select.options.length === count &&
        Array.from(select.options, (item, index) => item.value === String(min + index)).every(Boolean)) {
      return
    }
    const items = []
    for (let value = min; value <= max; value += 1) {
      items.push(option(String(value), t('agentRoles.maxConcurrentOption', { count: value })))
    }
    select.replaceChildren(...items)
  }

  function syncConcurrencyControl() {
    if (!liveControls) return
    const { concurrencyCard, concurrencySelect, concurrencyDropdown, concurrencyErrorEl } = liveControls
    syncConcurrencyOptions(concurrencySelect)
    const displayValue = pendingMaxConcurrent ?? snapshot.maxConcurrent
    concurrencySelect.value = String(displayValue)
    concurrencySelect.disabled = pending
    concurrencyCard.setAttribute('aria-busy', String(concurrencyPending))
    if (concurrencyError) {
      concurrencyErrorEl.hidden = false
      concurrencyErrorEl.textContent = concurrencyError.message || t('agentRoles.maxConcurrentFailed')
    } else {
      concurrencyErrorEl.hidden = true
      concurrencyErrorEl.textContent = ''
    }
    concurrencyDropdown?.sync?.()
  }

  function syncControls() {
    if (disposed || !liveControls) return
    syncConcurrencyControl()
    liveControls.reset.disabled = pending
    liveControls.add.disabled = pending || snapshot.roles.length >= snapshot.maxRoles
    if (liveControls.asideAdd) liveControls.asideAdd.disabled = pending
    if (liveControls.proceed) liveControls.proceed.disabled = pending
    if (liveControls.remove) liveControls.remove.disabled = pending
    liveControls.syncAvatar?.()
    liveControls.syncDirty?.()
  }

  function destroyDropdowns() {
    for (const handle of dropdowns) handle?.destroy?.()
    dropdowns = []
  }

  function enhance(select) {
    const api = window.ChonkyFishUI?.enhanceSelect
    if (typeof api !== 'function') return null
    const handle = api(select)
    if (handle) dropdowns.push(handle)
    return handle
  }

  function option(value, label) {
    const item = document.createElement('option')
    item.value = value
    item.textContent = label
    return item
  }

  function findProvider(providerId) {
    return snapshot.providers.find(item => item.id === providerId) || null
  }

  function routeSummary(role) {
    if (!role.providerId) return { driver: '', text: t('agentRoles.defaultProvider'), unavailable: false }
    const provider = findProvider(role.providerId)
    const driver = provider?.driver || role.providerId.split('.')[0]
    const unavailable = !provider || !provider.enabled || !provider.available
    const parts = [provider ? providerName(provider) : role.providerId]
    if (role.model) {
      const found = provider?.models?.find(item => item.id === role.model)
      parts.push(found?.name || role.model)
    }
    if (role.effort && driver === 'codex' && role.model) parts.push(role.effort)
    return { driver, text: parts.join(' · '), unavailable }
  }

  function updateProvider(row, providerId, preserveUnknown = false) {
    row.providerId = providerId
    const provider = findProvider(providerId)
    const modelSelect = row.modelSelect
    const models = provider?.models || []
    const previous = row.model
    const hasPrevious = !!previous && models.some(model => model.id === previous)
    modelSelect.replaceChildren(option('', t('agentRoles.defaultModel')),
      ...models.map(model => option(model.id, model.name || model.id)))
    if (previous && !hasPrevious && preserveUnknown) {
      modelSelect.append(option(previous, previous + ' · ' + t('agentRoles.unavailable')))
      row.model = previous
    } else {
      row.model = hasPrevious ? previous : ''
    }
    modelSelect.value = row.model
    modelSelect.disabled = pending || !providerId

    row.effortSelect.replaceChildren(option('', t('agentRoles.defaultEffort')))
    const model = models.find(item => item.id === row.model)
    const efforts = Array.isArray(model?.efforts)
      ? model.efforts.map(value => typeof value === 'string' ? value : value.id).filter(Boolean)
      : EFFORTS
    const isCodex = provider?.driver === 'codex' || (!provider && providerId.startsWith('codex'))
    const effortEnabled = isCodex && !!row.model
    if (effortEnabled) {
      row.effortSelect.append(...efforts.map(value => option(value, value)))
      if (model?.defaultEffort && !efforts.includes(model.defaultEffort)) {
        row.effortSelect.append(option(model.defaultEffort, model.defaultEffort))
      }
      if (preserveUnknown && row.effort && !efforts.includes(row.effort) && row.effort !== model?.defaultEffort) {
        row.effortSelect.append(option(row.effort, row.effort))
      }
    }
    row.effort = effortEnabled && (efforts.includes(row.effort) || (preserveUnknown && !!row.effort)) ? row.effort : ''
    row.effortSelect.value = row.effort
    row.effortSelect.disabled = pending || !effortEnabled
    if (row.effortRow) row.effortRow.classList.toggle('is-muted', !effortEnabled)
    if (row.modelRow) row.modelRow.classList.toggle('is-muted', !providerId)
    if (row.logoSlot) {
      const logo = providerLogo(provider?.driver || (providerId ? providerId.split('.')[0] : ''))
      row.logoSlot.replaceChildren(...(logo ? [logo] : []))
      row.logoSlot.hidden = !logo
    }
    row.modelDropdown?.sync?.()
    row.effortDropdown?.sync?.()
  }

  function ensureSelection() {
    if (!snapshot.roles.length) { selectedId = ''; return null }
    const hit = snapshot.roles.find(item => item.id === selectedId)
    if (hit) return hit
    selectedId = snapshot.roles[0].id
    return snapshot.roles[0]
  }

  async function saveMaxConcurrent(rawValue) {
    if (disposed || pending || concurrencyPending) {
      syncConcurrencyControl()
      return
    }
    const next = /^\d+$/.test(rawValue) ? Number(rawValue) : NaN
    if (!Number.isSafeInteger(next) || next < snapshot.minConcurrent || next > snapshot.maxConcurrentLimit) {
      syncConcurrencyControl()
      return
    }
    if (next === snapshot.maxConcurrent) {
      concurrencyError = null
      syncConcurrencyControl()
      return
    }
    pending = true
    concurrencyPending = true
    pendingMaxConcurrent = next
    concurrencyError = null
    syncControls()
    try {
      const result = await workspace.agentRoles({ action: 'setMaxConcurrent', maxConcurrent: next })
      if (!result || !Array.isArray(result.roles) || !Number.isSafeInteger(result.maxConcurrent)) {
        throw new Error(t('agentRoles.maxConcurrentFailed'))
      }
      applySnapshot(result)
    } catch (cause) {
      const message = typeof cause?.message === 'string' ? cause.message.trim() : ''
      concurrencyError = { message }
    } finally {
      pending = false
      concurrencyPending = false
      pendingMaxConcurrent = null
      syncControls()
    }
  }

  async function request(input, { silent = false, selectId = '' } = {}) {
    if (disposed || pending) return
    pending = true
    error = ''
    if (!silent) render()
    else syncControls()
    try {
      const result = await workspace.agentRoles(input)
      if (result && Array.isArray(result.roles)) {
        applySnapshot(result)
        if (input?.action === 'read' || input?.action === 'reset') concurrencyError = null
        if (selectId && result.roles.some(item => item.id === selectId)) selectedId = selectId
      }
    } catch (cause) {
      error = cause?.message || t('agentRoles.failed')
    }
    pending = false
    if (!disposed) render()
  }

  function buildConcurrencyCard() {
    const card = element('section', '', 'ar-card ar-concurrency')
    card.setAttribute('aria-label', t('agentRoles.maxConcurrentLabel'))
    const row = element('div', '', 'ar-concurrency-row')
    const copy = element('div', '', 'ar-concurrency-copy')
    const label = element('label', t('agentRoles.maxConcurrentLabel'), 'ar-row-label')
    label.htmlFor = 'agentRoleMaxConcurrent'
    const help = element('p', t('agentRoles.maxConcurrentHelp'), 'ar-concurrency-help')
    help.id = 'agentRoleMaxConcurrentHelp'
    copy.append(label, help)
    const control = element('div', '', 'ar-control ar-concurrency-control')
    const select = document.createElement('select')
    select.id = 'agentRoleMaxConcurrent'
    select.setAttribute('aria-label', t('agentRoles.maxConcurrentLabel'))
    select.setAttribute('aria-describedby', 'agentRoleMaxConcurrentHelp')
    syncConcurrencyOptions(select)
    select.value = String(pendingMaxConcurrent ?? snapshot.maxConcurrent)
    select.disabled = pending
    control.append(select)
    row.append(copy, control)
    const errorEl = element('div', '', 'ar-concurrency-error')
    errorEl.setAttribute('role', 'alert')
    card.append(row, errorEl)
    select.addEventListener('change', () => saveMaxConcurrent(select.value))
    return { card, select, errorEl }
  }

  function avatarLabel(avatarId) {
    const normalized = normalizeAgentAvatarId(avatarId)
    if (!normalized) return t('agentRoles.avatarAuto')
    const key = 'agentRoles.avatar.' + normalized
    const label = t(key)
    return label === key ? normalized : label
  }

  function avatarThumb(avatarId, className = '') {
    const wrap = element('span', '', ['ar-avatar-thumb', className].filter(Boolean).join(' '))
    wrap.dataset.character = avatarId
    wrap.setAttribute('aria-hidden', 'true')
    wrap.append(element('span', '', 'agent-avatar-art'))
    return wrap
  }

  function roleBadgeIcon(id) {
    const icon = element('span', '', 'ar-role-icon')
    icon.dataset.role = BUILTIN.has(id) ? id : 'custom'
    icon.append(svgIcon(ROLE_ICONS[id] || ROLE_ICONS.custom))
    return icon
  }

  function roleLeadingVisual(roleId, avatarId, className = '') {
    const normalized = normalizeAgentAvatarId(avatarId)
    return normalized ? avatarThumb(normalized, className) : roleBadgeIcon(roleId)
  }

  function addRole() {
    const id = 'role-' + Math.random().toString(36).slice(2, 8)
    focusTitleNext = true
    confirmReset = false
    request({ action: 'save', role: { id, title: t('agentRoles.newRole'), providerId: '', model: '', effort: '', whenToUse: '', avatarId: '' } }, { selectId: id })
  }

  function render() {
    if (disposed) return
    destroyDropdowns()
    liveControls = null
    avatarKeyNav = null
    const current = ensureSelection()
    const pane = element('div', '', 'agent-roles')

    const header = element('header', '', 'agent-roles-head')
    const heading = element('div', '', 'ar-head-copy')
    const titleRow = element('div', '', 'ar-head-title')
    titleRow.append(element('h2', t('agentRoles.title')),
      element('span', t('agentRoles.roleCount', { count: snapshot.roles.length, max: snapshot.maxRoles }), 'ar-count'))
    heading.append(titleRow, element('p', t('agentRoles.help')))

    const actions = element('div', '', 'agent-role-actions')
    const reset = element('button', '', 'cf-btn is-ghost is-sm ar-action-btn')
    reset.type = 'button'
    reset.disabled = pending
    reset.append(svgIcon(GLYPH_ICONS.reset), element('span', t('agentRoles.reset')))
    reset.addEventListener('click', () => { confirmReset = !confirmReset; render() })

    const add = element('button', '', 'cf-btn is-sm ar-action-btn ar-add-btn')
    add.type = 'button'
    add.disabled = pending || snapshot.roles.length >= snapshot.maxRoles
    add.append(svgIcon(GLYPH_ICONS.plus), element('span', t('agentRoles.add')))
    add.addEventListener('click', addRole)
    actions.append(reset, add)
    header.append(heading, actions)
    pane.append(header)

    let proceed = null
    if (confirmReset) {
      const confirm = element('div', '', 'agent-role-confirm')
      confirm.setAttribute('role', 'alert')
      confirm.append(svgIcon(GLYPH_ICONS.warn, 'ar-warn-icon'),
        element('span', t('agentRoles.confirmReset')))
      const confirmActions = element('div', '', 'ar-confirm-actions')
      const cancel = element('button', t('agentRoles.cancel'), 'cf-btn is-ghost is-sm')
      cancel.type = 'button'
      cancel.addEventListener('click', () => { confirmReset = false; render() })
      proceed = element('button', t('agentRoles.reset'), 'cf-btn is-primary is-sm')
      proceed.type = 'button'
      proceed.disabled = pending
      proceed.addEventListener('click', () => { confirmReset = false; request({ action: 'reset' }) })
      confirmActions.append(cancel, proceed)
      confirm.append(confirmActions)
      pane.append(confirm)
    }

    if (error) {
      const err = element('div', error, 'agent-role-error')
      err.setAttribute('role', 'alert')
      pane.append(err)
    }

    const concurrency = buildConcurrencyCard()
    pane.append(concurrency.card)

    if (!snapshot.roles.length) {
      const empty = element('div', '', 'agent-role-empty')
      empty.append(svgIcon(ROLE_ICONS.custom), element('p', t('agentRoles.empty')))
      pane.append(empty)
      root.replaceChildren(pane)
      liveControls = {
        concurrencyCard: concurrency.card,
        concurrencySelect: concurrency.select,
        concurrencyDropdown: enhance(concurrency.select),
        concurrencyErrorEl: concurrency.errorEl,
        reset,
        add,
        asideAdd: null,
        proceed,
        remove: null,
        syncAvatar: null,
        syncDirty: null,
      }
      syncConcurrencyControl()
      return
    }

    const grid = element('div', '', 'ar-grid')
    const aside = element('aside', '', 'ar-list')
    aside.setAttribute('aria-label', t('agentRoles.title'))
    const navList = element('div', '', 'ar-list-items')

    for (const role of snapshot.roles) {
      const active = current?.id === role.id
      const roleAvatarId = normalizeAgentAvatarId(role.avatarId)
      const item = element('button', '', 'ar-item')
      item.type = 'button'
      item.dataset.active = String(active)
      item.dataset.avatar = roleAvatarId || 'auto'
      item.setAttribute('aria-current', active ? 'true' : 'false')
      item.addEventListener('click', () => {
        if (selectedId === role.id) return
        selectedId = role.id
        render()
      })

      const copy = element('div', '', 'ar-item-copy')
      const head = element('div', '', 'ar-item-head')
      head.append(element('strong', role.title || role.id, 'truncate'))
      if (!roleAvatarId) {
        head.append(element('span', t('agentRoles.avatarAuto'), 'ar-avatar-tag is-auto'))
      } else {
        head.append(element('span', ' · ' + t('agentRoles.avatarOptionLabel', { name: avatarLabel(roleAvatarId) }), 'ar-visually-hidden'))
      }

      const summary = routeSummary(role)
      const subLine = element('div', '', 'ar-item-sub' + (summary.unavailable ? ' is-warn' : ''))
      const logo = providerLogo(summary.driver)
      if (logo) subLine.append(logo)
      subLine.append(element('span', summary.text, 'truncate'))
      item.title = [role.title || role.id, t('agentRoles.avatarOptionLabel', { name: avatarLabel(roleAvatarId) }), summary.text].filter(Boolean).join(' · ')

      copy.append(head, subLine)
      item.append(roleLeadingVisual(role.id, roleAvatarId, 'ar-item-avatar'), copy)
      navList.append(item)
    }

    aside.append(navList)

    let asideAdd = null
    if (snapshot.roles.length < snapshot.maxRoles) {
      asideAdd = element('button', '', 'ar-aside-add')
      asideAdd.type = 'button'
      asideAdd.disabled = pending
      asideAdd.append(svgIcon(GLYPH_ICONS.plus), element('span', t('agentRoles.add')))
      asideAdd.addEventListener('click', addRole)
      aside.append(asideAdd)
    }

    const initialAvatarId = normalizeAgentAvatarId(current.avatarId)
    const detail = element('form', '', 'ar-detail')
    const detailHead = element('div', '', 'ar-detail-head')
    const detailIdentity = element('div', '', 'ar-detail-identity')
    const detailAvatarSlot = element('div', '', 'ar-detail-avatar-slot')
    const detailMeta = element('div', '', 'ar-detail-meta')
    const titlePreview = element('h3', current.title || current.id, 'truncate')
    const detailBadges = element('div', '', 'ar-detail-badges')
    const detailAvatarTag = element('span', avatarLabel(initialAvatarId), 'ar-avatar-tag')
    detailBadges.append(element('code', current.id), detailAvatarTag)
    detailMeta.append(titlePreview, detailBadges)
    detailIdentity.append(detailAvatarSlot, detailMeta)
    detailHead.append(detailIdentity)

    // Group 1: Basic info
    const infoSection = element('section', '', 'ar-section')
    const infoCard = element('div', '', 'ar-card')

    const nameRow = element('label', '', 'ar-row')
    nameRow.append(element('span', t('agentRoles.name'), 'ar-row-label'))
    const name = document.createElement('input')
    name.className = 'ar-input'
    name.value = current.title || ''
    name.maxLength = 80
    name.setAttribute('aria-label', t('agentRoles.name'))
    name.placeholder = t('agentRoles.name')
    name.required = true
    nameRow.append(name)

    const descRow = element('label', '', 'ar-row ar-row-stack')
    descRow.append(element('span', t('agentRoles.whenToUse'), 'ar-row-label'))
    const description = document.createElement('textarea')
    description.className = 'ar-textarea'
    description.value = current.whenToUse || ''
    description.maxLength = 500
    description.rows = 2
    description.setAttribute('aria-label', t('agentRoles.whenToUse'))
    description.placeholder = t('agentRoles.whenToUse')
    descRow.append(description)

    infoCard.append(nameRow, descRow)
    infoSection.append(infoCard)

    // Group 2: Avatar selection (auto or fixed portrait)
    const avatarSection = element('section', '', 'ar-section')
    const avatarHeading = element('h4', t('agentRoles.avatar'))
    avatarHeading.id = 'agentRoleAvatarLabel'
    const avatarCard = element('div', '', 'ar-card ar-avatar-card')
    const avatarPicker = element('div', '', 'ar-avatar-picker')
    avatarPicker.setAttribute('role', 'radiogroup')
    avatarPicker.setAttribute('aria-labelledby', avatarHeading.id)
    avatarPicker.setAttribute('aria-describedby', 'agentRoleAvatarHelp')
    const avatarChoices = ['', ...AGENT_AVATAR_IDS]
    const avatarButtons = avatarChoices.map(avatarId => {
      const isAuto = avatarId === ''
      const labelText = avatarLabel(avatarId)
      const btn = element('button', '', 'ar-avatar-option' + (isAuto ? ' is-auto' : ''))
      btn.type = 'button'
      btn.dataset.avatar = avatarId
      btn.setAttribute('role', 'radio')
      btn.setAttribute('aria-label', t('agentRoles.avatarOptionLabel', { name: labelText }))
      btn.title = labelText
      const preview = isAuto
        ? (() => {
          const badge = element('span', '', 'ar-avatar-auto-badge')
          badge.setAttribute('aria-hidden', 'true')
          badge.append(svgIcon(GLYPH_ICONS.auto))
          return badge
        })()
        : avatarThumb(avatarId, 'ar-picker-avatar')
      const check = element('span', '', 'ar-avatar-check')
      check.setAttribute('aria-hidden', 'true')
      check.append(svgIcon(GLYPH_ICONS.check))
      btn.append(preview, element('span', labelText, 'ar-avatar-name'), check)
      btn.addEventListener('click', () => {
        if (pending) return
        data.avatarId = avatarId
        syncAvatar()
        syncDirty()
      })
      avatarPicker.append(btn)
      return btn
    })
    avatarKeyNav = {
      picker: avatarPicker,
      onKey(event, optionBtn) {
        const currentIndex = avatarButtons.indexOf(optionBtn)
        if (currentIndex < 0) return
        let nextIndex = -1
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % avatarButtons.length
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + avatarButtons.length) % avatarButtons.length
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = avatarButtons.length - 1
        else if (event.key === ' ' || event.key === 'Enter') nextIndex = currentIndex
        if (nextIndex < 0) return
        event.preventDefault()
        event.stopPropagation()
        const target = avatarButtons[nextIndex]
        data.avatarId = target.dataset.avatar || ''
        syncAvatar()
        syncDirty()
        target.focus()
      },
    }
    const avatarHelp = element('p', t('agentRoles.avatarHelp'), 'ar-avatar-help')
    avatarHelp.id = 'agentRoleAvatarHelp'
    avatarCard.append(avatarPicker, avatarHelp)
    avatarSection.append(avatarHeading, avatarCard)

    // Group 3: Model routing
    const routeSection = element('section', '', 'ar-section')
    routeSection.append(element('h4', t('agentRoles.provider') + ' · ' + t('agentRoles.model')))
    const routeCard = element('div', '', 'ar-card agent-role-route')

    const providerSelect = document.createElement('select')
    providerSelect.setAttribute('aria-label', t('agentRoles.provider'))
    providerSelect.append(option('', t('agentRoles.defaultProvider')))
    const available = snapshot.providers.filter(provider => provider.enabled && provider.available)
    providerSelect.append(...available.map(provider => option(provider.id, providerName(provider))))
    if (current.providerId && !available.some(provider => provider.id === current.providerId)) {
      providerSelect.append(option(current.providerId, current.providerId + ' · ' + t('agentRoles.unavailable')))
    }
    providerSelect.value = current.providerId || ''

    const modelSelect = document.createElement('select')
    modelSelect.setAttribute('aria-label', t('agentRoles.model'))

    const effortSelect = document.createElement('select')
    effortSelect.setAttribute('aria-label', t('agentRoles.effort'))

    const providerRow = element('div', '', 'ar-row')
    providerRow.append(element('span', t('agentRoles.provider'), 'ar-row-label'))
    const providerControl = element('div', '', 'ar-control')
    const logoSlot = element('span', '', 'ar-control-logo')
    providerControl.append(logoSlot, providerSelect)
    providerRow.append(providerControl)

    const modelRow = element('div', '', 'ar-row')
    modelRow.append(element('span', t('agentRoles.model'), 'ar-row-label'))
    const modelControl = element('div', '', 'ar-control')
    modelControl.append(modelSelect)
    modelRow.append(modelControl)

    const effortRow = element('div', '', 'ar-row')
    effortRow.append(element('span', t('agentRoles.effort'), 'ar-row-label'))
    const effortControl = element('div', '', 'ar-control')
    effortControl.append(effortSelect)
    effortRow.append(effortControl)

    routeCard.append(providerRow, modelRow, effortRow)
    routeSection.append(routeCard)

    const data = {
      avatarId: initialAvatarId,
      providerId: current.providerId || '',
      model: current.model || '',
      effort: current.effort || '',
      modelSelect,
      effortSelect,
      modelRow,
      effortRow,
      logoSlot,
      modelDropdown: null,
      effortDropdown: null,
    }

    function syncAvatar() {
      const selected = normalizeAgentAvatarId(data.avatarId)
      data.avatarId = selected
      detailAvatarSlot.replaceChildren(roleLeadingVisual(current.id, selected, 'ar-detail-avatar'))
      detailAvatarTag.textContent = avatarLabel(selected)
      detailAvatarTag.classList.toggle('is-auto', !selected)
      detailAvatarTag.dataset.avatar = selected || 'auto'
      for (const btn of avatarButtons) {
        const checked = (btn.dataset.avatar || '') === selected
        btn.setAttribute('aria-checked', String(checked))
        btn.tabIndex = checked ? 0 : -1
        btn.classList.toggle('is-selected', checked)
        btn.disabled = pending
      }
    }

    const save = element('button', t('agentRoles.save'), 'cf-btn is-primary is-sm ar-save-btn')
    save.type = 'submit'

    function isDirty() {
      return name.value.trim() !== (current.title || '') ||
        description.value.trim() !== (current.whenToUse || '') ||
        data.avatarId !== initialAvatarId ||
        data.providerId !== (current.providerId || '') ||
        data.model !== (current.model || '') ||
        data.effort !== (current.effort || '')
    }

    function syncDirty() {
      const dirty = isDirty()
      titlePreview.textContent = name.value.trim() || current.id
      save.disabled = pending || !dirty
      save.classList.toggle('is-dirty', dirty)
    }

    const footer = element('div', '', 'ar-detail-footer')

    const remove = element('button', t('agentRoles.delete'), 'cf-btn is-ghost is-sm ar-delete-btn')
    remove.type = 'button'
    remove.disabled = pending
    remove.addEventListener('click', () => request({ action: 'delete', id: current.id }))
    footer.append(remove)

    footer.append(save)

    detail.append(detailHead, infoSection, avatarSection, routeSection, footer)
    grid.append(aside, detail)
    pane.append(grid)
    root.replaceChildren(pane)

    // Enhance selects after mounting into DOM so measurements & menus work cleanly.
    const concurrencyDropdown = enhance(concurrency.select)
    const providerDropdown = enhance(providerSelect)
    data.modelDropdown = enhance(modelSelect)
    data.effortDropdown = enhance(effortSelect)
    liveControls = {
      concurrencyCard: concurrency.card,
      concurrencySelect: concurrency.select,
      concurrencyDropdown,
      concurrencyErrorEl: concurrency.errorEl,
      reset,
      add,
      asideAdd,
      proceed,
      remove,
      syncAvatar,
      syncDirty,
    }
    syncConcurrencyControl()
    updateProvider(data, data.providerId, true)
    providerDropdown?.sync?.()
    syncAvatar()
    syncDirty()

    name.addEventListener('input', syncDirty)
    description.addEventListener('input', syncDirty)
    providerSelect.addEventListener('change', () => {
      data.model = ''
      data.effort = ''
      updateProvider(data, providerSelect.value)
      syncDirty()
    })
    modelSelect.addEventListener('change', () => {
      data.model = modelSelect.value
      data.effort = ''
      updateProvider(data, data.providerId)
      syncDirty()
    })
    effortSelect.addEventListener('change', () => {
      data.effort = effortSelect.value
      syncDirty()
    })
    detail.addEventListener('submit', event => {
      event.preventDefault()
      request({ action: 'save', role: {
        id: current.id,
        title: name.value.trim(),
        providerId: data.providerId,
        model: data.model,
        effort: data.effort,
        whenToUse: description.value.trim(),
        avatarId: data.avatarId,
      } })
    })

    if (focusTitleNext) {
      focusTitleNext = false
      name.focus()
      name.select()
    }
  }

  render()
  const unlisten = onLocaleChange(() => render())
  return {
    show(visible) {
      if (visible && !pending) request({ action: 'read' }, { silent: snapshot.roles.length > 0 })
    },
    refresh() { return request({ action: 'read' }) },
    dispose() {
      disposed = true
      liveControls = null
      avatarKeyNav = null
      window.removeEventListener('keydown', handleAvatarKeyDown, true)
      destroyDropdowns()
      unlisten()
    },
  }
}
