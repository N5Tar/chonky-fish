(async () => {
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const get = id => document.getElementById(id)
  const query = selector => document.querySelector(selector)
  const channel = new MessageChannel()
  const tick = () => new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(null) })

  const defaultRoles = () => [
    { id: 'coding', title: '编码', providerId: '', model: '', effort: '', whenToUse: '实现与修复' },
    { id: 'ui', title: '界面', providerId: '', model: '', effort: '', whenToUse: '交互与样式', avatarId: '' },
    { id: 'review', title: '审查', providerId: '', model: '', effort: '', whenToUse: '检查问题', avatarId: 'shark' },
    { id: 'fast', title: '速查', providerId: '', model: '', effort: '', whenToUse: '快速检索' },
  ]
  const providers = [
    { id: 'codex', driver: 'codex', name: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['low', 'medium', 'high'] }] },
  ]
  let roles = defaultRoles()
  let maxConcurrent = 8
  const minConcurrent = 1
  const maxConcurrentLimit = 8

  const roleSnapshot = () => ({
    roles: structuredClone(roles),
    providers: structuredClone(providers),
    maxRoles: 8,
    maxConcurrent,
    minConcurrent,
    maxConcurrentLimit,
  })

  const state = {
    revision: 1,
    locale: 'zh-CN',
    resolvedLocale: 'zh-CN',
    details: false,
    providerSettings: false,
    followUpMode: 'steer',
    projects: [{ id: 'p', name: '项目', path: '/tmp/agent-roles-ui' }],
    providers: { codex: { driver: 'codex', enabled: true, available: true, name: 'Codex', models: [{ id: 'gpt-5', name: 'GPT-5' }] } },
    threads: [{ id: 'a', projectId: 'p', title: '子智能体设置测试', provider: 'codex', status: 'completed', draft: '', messages: [] }],
  }

  let agentRoleMode = 'auto' // 'auto' | 'hold'
  const heldAgentRoleCalls = []
  const seenAgentRoleCalls = []

  function respond(msg, payload) {
    window.receiveWork({ requestId: msg.requestId, ...payload })
  }

  function answer() {
    for (const msg of [...window.calls]) {
      const idx = window.calls.indexOf(msg)
      if (msg.type === 'agentRoles') {
        if (agentRoleMode === 'hold') {
          window.calls.splice(idx, 1)
          seenAgentRoleCalls.push(msg)
          heldAgentRoleCalls.push(msg)
          continue
        }
        window.calls.splice(idx, 1)
        seenAgentRoleCalls.push(msg)
        if (msg.input.action === 'read') {
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        } else if (msg.input.action === 'reset') {
          roles = defaultRoles()
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        } else if (msg.input.action === 'setMaxConcurrent') {
          maxConcurrent = msg.input.maxConcurrent
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        } else if (msg.input.action === 'save') {
          const role = structuredClone(msg.input.role)
          const existing = roles.findIndex(item => item.id === role.id)
          if (existing >= 0) roles[existing] = role
          else roles.push(role)
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        } else if (msg.input.action === 'delete') {
          roles = roles.filter(item => item.id !== msg.input.id)
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        } else {
          respond(msg, { ok: true, data: roleSnapshot(), state: structuredClone(state) })
        }
        continue
      }
      window.calls.splice(idx, 1)
      if (msg.type === 'snapshot') {
        respond(msg, { ok: true, state: structuredClone(state) })
      } else if (msg.type === 'loadRefs') {
        respond(msg, { ok: true, git: { isRepo: false, refs: [], worktrees: [] } })
      } else if (msg.type === 'setLocale') {
        state.revision++
        state.locale = msg.locale
        state.resolvedLocale = msg.locale === 'en' ? 'en' : 'zh-CN'
        respond(msg, { ok: true, state: structuredClone(state) })
      }
    }
  }

  async function settle(steps = 12) {
    for (let i = 0; i < steps; i++) { answer(); await tick() }
  }

  async function setLocale(locale) {
    state.revision++
    state.locale = locale
    state.resolvedLocale = locale
    window.receiveWork({ type: 'update', state: structuredClone(state) })
    await settle()
  }

  function concurrencyTrigger() {
    return query('.ar-concurrency-control .cf-dropdown-trigger')
  }

  function assertNoOverflow(label) {
    const pane = query('.agent-roles')
    const card = query('.ar-concurrency')
    const control = query('.ar-concurrency-control')
    check(pane && card && control, label + ': missing concurrency elements')
    check(pane.scrollWidth <= pane.clientWidth + 1, label + ': pane horizontal overflow')
    const cardRect = card.getBoundingClientRect()
    const ctrlRect = control.getBoundingClientRect()
    check(cardRect.width > 0 && ctrlRect.width > 0, label + ': zero width element')
    check(ctrlRect.left >= cardRect.left - 1 && ctrlRect.right <= cardRect.right + 1, label + ': control escaped card bounds')
    check(ctrlRect.bottom <= cardRect.bottom + 1, label + ': control escaped card bottom')
  }

  function assertDistinctTheme(theme) {
    document.documentElement.dataset.fish = theme
    const card = query('.ar-concurrency')
    const label = query('.ar-concurrency-copy .ar-row-label')
    const trigger = concurrencyTrigger()
    const cardBg = getComputedStyle(card).backgroundColor
    const labelColor = getComputedStyle(label).color
    const triggerBg = getComputedStyle(trigger).backgroundColor
    const triggerColor = getComputedStyle(trigger).color
    check(cardBg !== 'rgba(0, 0, 0, 0)' && cardBg !== labelColor, theme + ': card bg/text indistinct')
    check(triggerBg !== 'rgba(0, 0, 0, 0)' && triggerBg !== triggerColor, theme + ': trigger bg/text indistinct')
    const avatarCard = query('.ar-avatar-card')
    const selectedOpt = query('.ar-avatar-option.is-selected')
    const optName = selectedOpt?.querySelector('.ar-avatar-name')
    if (avatarCard && selectedOpt && optName) {
      const avCardBg = getComputedStyle(avatarCard).backgroundColor
      const optBg = getComputedStyle(selectedOpt).backgroundColor
      const optColor = getComputedStyle(optName).color
      check(avCardBg !== 'rgba(0, 0, 0, 0)' && optBg !== 'rgba(0, 0, 0, 0)' && optBg !== optColor, theme + ': avatar option bg/text indistinct')
    }
    delete document.documentElement.dataset.fish
  }

  function assertAvatarPickerBounds(label) {
    const pane = query('.agent-roles')
    const card = query('.ar-avatar-card')
    const picker = query('.ar-avatar-picker')
    check(pane && card && picker, label + ': missing avatar picker elements')
    check(pane.scrollWidth <= pane.clientWidth + 1, label + ': pane overflow with avatar picker')
    const cardRect = card.getBoundingClientRect()
    const pickerRect = picker.getBoundingClientRect()
    check(pickerRect.left >= cardRect.left - 1 && pickerRect.right <= cardRect.right + 1, label + ': picker escaped card bounds')
    const options = Array.from(picker.querySelectorAll('.ar-avatar-option'))
    check(options.length === 7, label + ': expected auto + 6 avatar options, got ' + options.length)
    for (const opt of options) {
      const r = opt.getBoundingClientRect()
      check(r.width > 0 && r.height > 0, label + ': zero size avatar option')
      check(r.left >= pickerRect.left - 1 && r.right <= pickerRect.right + 1, label + ': avatar option escaped picker bounds: ' + opt.dataset.avatar)
    }
  }

  await settle()

  // 1. Open Settings and verify search hits in Chinese and English.
  get('settings').click()
  await settle()
  check(get('workSettings').open, 'settings dialog did not open')
  const search = query('#workSettings .prefs-search input')
  search.value = '并发'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  check(!query('#workSettings button[data-setting="agentRoles"]').hidden, 'Chinese search "并发" missed agentRoles')
  search.value = '批量'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  check(!query('#workSettings button[data-setting="agentRoles"]').hidden, 'Chinese search "批量" missed agentRoles')

  await setLocale('en')
  search.value = 'concurrency'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  check(!query('#workSettings button[data-setting="agentRoles"]').hidden, 'English search "concurrency" missed agentRoles')
  search.value = ''
  search.dispatchEvent(new Event('input', { bubbles: true }))

  await setLocale('zh-CN')
  query('#workSettings button[data-setting="agentRoles"]').click()
  await settle()

  // 2. Verify initial readback, role count vs concurrency distinction, and native-style dropdown options 1..8.
  check(seenAgentRoleCalls.some(c => c.input.action === 'read'), 'opening agentRoles did not request read')
  check(query('.ar-count')?.textContent === '4 / 8 个角色', 'role count pill should clearly say roles: ' + query('.ar-count')?.textContent)
  const select = get('agentRoleMaxConcurrent')
  const trigger = concurrencyTrigger()
  check(select && trigger, 'missing enhanced concurrency select')
  check(select.value === '8', 'initial maxConcurrent should be 8')
  check(trigger.textContent.trim() === '8 个', 'initial trigger label mismatch: ' + trigger.textContent)
  check(trigger.getAttribute('aria-label') === '每会话并发上限', 'trigger aria-label mismatch')
  const optionValues = Array.from(select.options, opt => opt.value)
  check(optionValues.join(',') === '1,2,3,4,5,6,7,8', 'expected options 1..8, got ' + optionValues.join(','))
  const helpText = query('#agentRoleMaxConcurrentHelp')?.textContent || ''
  check(helpText.includes('单次批量') && helpText.includes('不会打断'), 'missing batch/running-task help text: ' + helpText)
  assertNoOverflow('zh-wide-or-narrow')
  assertDistinctTheme('light')
  assertDistinctTheme('dark')

  // 3. Edit role draft without saving, then change concurrency via enhanced pop-up button.
  const nameInput = query('.ar-detail input.ar-input')
  const descInput = query('.ar-detail textarea.ar-textarea')
  const providerSelect = query('.agent-role-route select[aria-label="提供方"]')
  const roleSaveBtn = query('.ar-save-btn')
  check(nameInput && descInput && providerSelect && roleSaveBtn, 'missing role editor controls')
  nameInput.value = '代码工程师（草稿）'
  nameInput.dispatchEvent(new Event('input', { bubbles: true }))
  descInput.value = '负责复杂重构'
  descInput.dispatchEvent(new Event('input', { bubbles: true }))
  providerSelect.value = 'codex'
  providerSelect.dispatchEvent(new Event('change', { bubbles: true }))
  query('.ar-avatar-option[data-avatar="whale"]').click()
  check(!roleSaveBtn.disabled, 'role save button should be enabled when draft is dirty')
  check(query('.ar-avatar-option[data-avatar="whale"]').getAttribute('aria-checked') === 'true', 'whale draft should be checked')

  // Hold the setMaxConcurrent call to test immediate save, optimistic display, duplicate prevention, and draft preservation.
  seenAgentRoleCalls.length = 0
  heldAgentRoleCalls.length = 0
  agentRoleMode = 'hold'

  trigger.click()
  await tick()
  const menuOptions = Array.from(document.querySelectorAll('.cf-dropdown-menu.is-open .cf-dropdown-option, .cf-dropdown-menu .cf-dropdown-option'))
    .filter(btn => btn.closest('.cf-dropdown-menu')?.getAttribute('aria-label') === '每会话并发上限')
  const opt3 = menuOptions.find(btn => btn.textContent.trim() === '3 个')
  check(opt3, 'dropdown menu missing "3 个" option')
  opt3.click()
  await settle(6)

  check(heldAgentRoleCalls.length === 1, 'expected exactly 1 setMaxConcurrent request, got ' + heldAgentRoleCalls.length)
  check(heldAgentRoleCalls[0].input.action === 'setMaxConcurrent' && heldAgentRoleCalls[0].input.maxConcurrent === 3, 'wrong setMaxConcurrent payload')
  check(get('agentRoleMaxConcurrent').disabled === true, 'select should be disabled while saving')
  check(concurrencyTrigger().disabled === true, 'trigger should be disabled while saving')
  check(query('.ar-concurrency').getAttribute('aria-busy') === 'true', 'card should set aria-busy while saving')
  check(concurrencyTrigger().textContent.trim() === '3 个', 'trigger should hold selected value while saving')
  check(query('.ar-action-btn').disabled === true && query('.ar-add-btn').disabled === true && query('.ar-save-btn').disabled === true, 'role mutation buttons should disable while saving')

  // Attempt duplicate change while request is in flight.
  get('agentRoleMaxConcurrent').value = '5'
  get('agentRoleMaxConcurrent').dispatchEvent(new Event('change', { bubbles: true }))
  await settle(4)
  check(heldAgentRoleCalls.length === 1, 'duplicate request fired while pending')
  check(get('agentRoleMaxConcurrent').value === '3', 'in-flight synthetic change should revert to pending value 3')

  // Resolve with 3.
  maxConcurrent = 3
  respond(heldAgentRoleCalls.shift(), { ok: true, data: roleSnapshot(), state: structuredClone(state) })
  agentRoleMode = 'auto'
  await settle()

  check(get('agentRoleMaxConcurrent').value === '3', 'value should remain 3 after save')
  check(concurrencyTrigger().textContent.trim() === '3 个', 'trigger label should be 3 个 after save')
  check(!get('agentRoleMaxConcurrent').disabled && !concurrencyTrigger().disabled, 'controls should re-enable after save')
  check(query('.ar-concurrency').getAttribute('aria-busy') === 'false', 'aria-busy should clear after save')
  check(query('.ar-concurrency-error').hidden, 'error banner should stay hidden after success')
  // Verify role draft survived completely untouched.
  check(query('.ar-detail input.ar-input').value === '代码工程师（草稿）', 'role name draft was lost after save')
  check(query('.ar-detail textarea.ar-textarea').value === '负责复杂重构', 'role whenToUse draft was lost after save')
  check(query('.agent-role-route select[aria-label="提供方"]').value === 'codex', 'role provider draft was lost after save')
  check(query('.ar-avatar-option[data-avatar="whale"]').getAttribute('aria-checked') === 'true', 'role avatar draft was lost after save')
  check(query('.ar-detail-avatar')?.dataset.character === 'whale', 'role detail avatar preview was lost after save')
  check(!query('.ar-save-btn').disabled, 'role save button should remain enabled for dirty draft')

  // 4. Verify authoritative server echo when backend returns a clamped/different maxConcurrent.
  seenAgentRoleCalls.length = 0
  heldAgentRoleCalls.length = 0
  agentRoleMode = 'hold'
  get('agentRoleMaxConcurrent').value = '6'
  get('agentRoleMaxConcurrent').dispatchEvent(new Event('change', { bubbles: true }))
  await settle(4)
  check(heldAgentRoleCalls.length === 1 && heldAgentRoleCalls[0].input.maxConcurrent === 6, 'expected setMaxConcurrent(6)')
  maxConcurrent = 5
  respond(heldAgentRoleCalls.shift(), { ok: true, data: roleSnapshot(), state: structuredClone(state) })
  agentRoleMode = 'auto'
  await settle()
  check(get('agentRoleMaxConcurrent').value === '5' && concurrencyTrigger().textContent.trim() === '5 个', 'should echo authoritative server maxConcurrent 5')

  // 5. Verify failure reverts to previous value, shows alert, and preserves role draft.
  heldAgentRoleCalls.length = 0
  agentRoleMode = 'hold'
  get('agentRoleMaxConcurrent').value = '2'
  get('agentRoleMaxConcurrent').dispatchEvent(new Event('change', { bubbles: true }))
  await settle(4)
  check(heldAgentRoleCalls.length === 1 && heldAgentRoleCalls[0].input.maxConcurrent === 2, 'expected setMaxConcurrent(2)')
  respond(heldAgentRoleCalls.shift(), { ok: false, error: '并发上限保存失败：模拟错误' })
  agentRoleMode = 'auto'
  await settle()

  check(get('agentRoleMaxConcurrent').value === '5', 'failed save should revert select to 5')
  check(concurrencyTrigger().textContent.trim() === '5 个', 'failed save should revert trigger label to 5 个')
  const errEl = query('.ar-concurrency-error')
  check(errEl && !errEl.hidden && errEl.getAttribute('role') === 'alert', 'failure alert should be visible')
  check(errEl.textContent.includes('并发上限保存失败：模拟错误'), 'unexpected error text: ' + errEl.textContent)
  check(query('.ar-detail input.ar-input').value === '代码工程师（草稿）', 'role name draft was lost after failed save')
  check(query('.ar-detail textarea.ar-textarea').value === '负责复杂重构', 'role whenToUse draft was lost after failed save')
  check(query('.agent-role-route select[aria-label="提供方"]').value === 'codex', 'role provider draft was lost after failed save')
  check(query('.ar-avatar-option[data-avatar="whale"]').getAttribute('aria-checked') === 'true', 'role avatar draft was lost after failed save')
  check(!query('.ar-save-btn').disabled, 'role save button should remain enabled after failed concurrency save')

  // 6. Verify role reset flow is unaffected and preserves concurrency setting.
  query('.agent-role-actions .ar-action-btn').click() // open reset confirm
  await tick()
  check(query('.agent-role-confirm'), 'confirmReset banner should open')
  get('agentRoleMaxConcurrent').value = '4'
  get('agentRoleMaxConcurrent').dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  check(get('agentRoleMaxConcurrent').value === '4' && concurrencyTrigger().textContent.trim() === '4 个', 'concurrency change to 4 failed while confirmReset open')
  check(query('.ar-concurrency-error').hidden, 'error banner should clear after successful change')
  check(query('.agent-role-confirm'), 'confirmReset banner should stay open after concurrency change')

  seenAgentRoleCalls.length = 0
  query('.ar-confirm-actions .is-primary').click()
  await settle()
  check(seenAgentRoleCalls.some(c => c.input.action === 'reset'), 'reset button should send action reset')
  check(get('agentRoleMaxConcurrent').value === '4' && concurrencyTrigger().textContent.trim() === '4 个', 'reset should preserve server maxConcurrent 4')
  check(query('.ar-detail input.ar-input').value === '编码', 'reset should restore default role title')

  // 7. Verify English i18n and layout bounds in English too.
  await setLocale('en')
  check(query('.ar-count')?.textContent === '4 / 8 roles', 'English role count mismatch: ' + query('.ar-count')?.textContent)
  check(query('.ar-concurrency-copy .ar-row-label')?.textContent === 'Max concurrent per session', 'English concurrency label mismatch')
  const enHelp = query('#agentRoleMaxConcurrentHelp')?.textContent || ''
  check(enHelp.includes('single-batch') && enHelp.includes('interrupt'), 'English help text mismatch: ' + enHelp)
  check(concurrencyTrigger().textContent.trim() === '4', 'English trigger label mismatch: ' + concurrencyTrigger().textContent)
  check(Array.from(get('agentRoleMaxConcurrent').options, opt => opt.textContent).join(',') === '1,2,3,4,5,6,7,8', 'English options mismatch')
  assertNoOverflow('en')
  assertDistinctTheme('dark')

  // 8. Close and reopen settings to confirm echo readback.
  await setLocale('zh-CN')
  get('closeSettings').click()
  await settle()
  seenAgentRoleCalls.length = 0
  get('settings').click()
  await settle()
  check(seenAgentRoleCalls.some(c => c.input.action === 'read'), 'reopening settings should re-read agentRoles')
  check(get('agentRoleMaxConcurrent').value === '4' && concurrencyTrigger().textContent.trim() === '4 个', 'reopen should echo persisted maxConcurrent 4')

  // 9. Empty roles state still shows concurrency control cleanly.
  roles = []
  get('closeSettings').click()
  await settle()
  get('settings').click()
  await settle()
  check(query('.agent-role-empty'), 'expected empty state when roles=[]')
  check(get('agentRoleMaxConcurrent')?.value === '4' && concurrencyTrigger()?.textContent.trim() === '4 个', 'concurrency control should still render and work in empty state')
  assertNoOverflow('empty')
  // 10. Verify role avatar list indicators, legacy default-auto, theme CSS vars, keyboard navigation, save & add flows, dark & narrow layouts.
  roles = defaultRoles()
  get('closeSettings').click()
  await settle()
  get('settings').click()
  await settle()

  const listItems = () => Array.from(document.querySelectorAll('.ar-list-items .ar-item'))
  const byRoleId = id => listItems().find(btn => btn.querySelector('strong')?.textContent === id)
  check(listItems().length === 4, 'expected 4 roles')
  const codingItem = byRoleId('编码')
  const uiItem = byRoleId('界面')
  const reviewItem = byRoleId('审查')
  const fastItem = byRoleId('速查')
  check(codingItem?.dataset.avatar === 'auto' && codingItem.querySelector('.ar-avatar-tag.is-auto')?.textContent === '自动', 'legacy coding without avatarId should show auto badge')
  check(uiItem?.dataset.avatar === 'auto' && uiItem.querySelector('.ar-avatar-tag.is-auto')?.textContent === '自动', 'empty avatarId ui should show auto badge')
  check(fastItem?.dataset.avatar === 'auto' && fastItem.querySelector('.ar-avatar-tag.is-auto')?.textContent === '自动', 'legacy fast without avatarId should show auto badge')
  check(reviewItem?.dataset.avatar === 'shark' && !reviewItem.querySelector('.ar-avatar-tag.is-auto') && reviewItem.querySelector('.ar-item-avatar')?.dataset.character === 'shark', 'review with shark avatarId should show shark portrait without auto badge')

  // Help text clearly explains auto non-duplicating and fixed-for-future-tasks semantics.
  const avatarHelp = query('#agentRoleAvatarHelp')?.textContent || ''
  check(avatarHelp.includes('不重复') && avatarHelp.includes('新任务'), 'missing Chinese avatar help text: ' + avatarHelp)
  check(query('.ar-avatar-option[data-avatar=""]')?.getAttribute('aria-checked') === 'true', 'legacy coding should default auto radio checked')
  check(query('.ar-save-btn').disabled === true, 'initial legacy role should not be dirty')
  assertAvatarPickerBounds('zh-wide')

  // Confirm avatars read from --agent-avatar-<id> and thumbnails honor --fish-avatar-surface without covering art.
  reviewItem.click()
  await settle()
  check(query('.ar-detail-avatar')?.dataset.character === 'shark', 'detail header should show shark portrait')
  const thumb = query('.ar-picker-avatar[data-character="shark"]')
  const art = thumb?.querySelector('.agent-avatar-art')
  check(thumb && art, 'missing shark picker thumb/art')
  check(getComputedStyle(art).backgroundImage !== 'none', 'shark art should resolve from --agent-avatar-shark CSS variable')
  const prevSurface = document.documentElement.style.getPropertyValue('--fish-avatar-surface')
  const testGradient = 'linear-gradient(135deg, rgb(12, 34, 56), rgb(78, 90, 112))'
  document.documentElement.style.setProperty('--fish-avatar-surface', testGradient)
  check(getComputedStyle(thumb).backgroundImage.includes('linear-gradient'), 'thumb should apply --fish-avatar-surface')
  check(getComputedStyle(art).backgroundImage !== 'none', '--fish-avatar-surface must not clear portrait art')
  if (prevSurface) document.documentElement.style.setProperty('--fish-avatar-surface', prevSurface)
  else document.documentElement.style.removeProperty('--fish-avatar-surface')

  // Keyboard navigation with roving tabindex inside radiogroup (no premature form submit).
  seenAgentRoleCalls.length = 0
  const sendKey = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  const radioOf = id => query(`.ar-avatar-option[data-avatar="${id}"]`)
  radioOf('shark').focus()
  sendKey(radioOf('shark'), 'ArrowRight')
  check(document.activeElement === radioOf('puffer') && radioOf('puffer').getAttribute('aria-checked') === 'true' && radioOf('puffer').tabIndex === 0 && radioOf('shark').tabIndex === -1, 'ArrowRight should move focus and check puffer')
  sendKey(radioOf('puffer'), 'ArrowRight')
  check(document.activeElement === radioOf('') && radioOf('').getAttribute('aria-checked') === 'true', 'ArrowRight should wrap puffer to auto')
  sendKey(radioOf(''), 'ArrowLeft')
  check(document.activeElement === radioOf('puffer') && radioOf('puffer').getAttribute('aria-checked') === 'true', 'ArrowLeft should wrap auto to puffer')
  sendKey(radioOf('puffer'), 'Home')
  check(document.activeElement === radioOf('') && radioOf('').getAttribute('aria-checked') === 'true', 'Home should select auto')
  sendKey(radioOf(''), 'End')
  check(document.activeElement === radioOf('puffer') && radioOf('puffer').getAttribute('aria-checked') === 'true', 'End should select last avatar puffer')
  sendKey(radioOf('puffer'), ' ')
  sendKey(radioOf('puffer'), 'Enter')
  check(!seenAgentRoleCalls.some(c => c.input.action === 'save'), 'keyboard radio navigation must not prematurely submit form')

  // Save fixed avatar change without altering routing/model/effort.
  radioOf('whale').click()
  check(query('.ar-detail-avatar')?.dataset.character === 'whale' && !query('.ar-save-btn').disabled, 'whale click should live-preview and dirty form')
  seenAgentRoleCalls.length = 0
  query('.ar-save-btn').click()
  await settle()
  const saveWhale = seenAgentRoleCalls.find(c => c.input.action === 'save')
  check(saveWhale && Object.keys(saveWhale.input.role).sort().join(',') === 'avatarId,effort,id,model,providerId,title,whenToUse', 'unexpected save role payload keys: ' + JSON.stringify(saveWhale?.input?.role))
  check(saveWhale.input.role.avatarId === 'whale' && saveWhale.input.role.providerId === '' && saveWhale.input.role.model === '' && saveWhale.input.role.effort === '', 'save whale altered routing fields')
  check(byRoleId('审查')?.dataset.avatar === 'whale' && byRoleId('审查').querySelector('.ar-item-avatar')?.dataset.character === 'whale', 'saved review should display whale in list')
  check(query('.ar-save-btn').disabled === true, 'save button should reset clean after save')

  // Switch back to Auto and confirm avatarId === '' persists.
  radioOf('').click()
  seenAgentRoleCalls.length = 0
  query('.ar-save-btn').click()
  await settle()
  const saveAuto = seenAgentRoleCalls.find(c => c.input.action === 'save')
  check(saveAuto?.input.role.avatarId === '', 'saving Auto must send empty avatarId string')
  check(byRoleId('审查')?.dataset.avatar === 'auto' && byRoleId('审查').querySelector('.ar-avatar-tag.is-auto')?.textContent === '自动', 'review should return to Auto badge')

  // Add new role sends avatarId: '' and lets user immediately pick and save a fixed avatar.
  seenAgentRoleCalls.length = 0
  query('.ar-add-btn').click()
  await settle()
  const addCall = seenAgentRoleCalls.find(c => c.input.action === 'save')
  check(addCall?.input.role.avatarId === '', 'adding role should send avatarId: ""')
  check(query('.ar-avatar-option[data-avatar=""]')?.getAttribute('aria-checked') === 'true', 'new role should default to Auto')
  radioOf('starfish').click()
  seenAgentRoleCalls.length = 0
  query('.ar-save-btn').click()
  await settle()
  const saveNew = seenAgentRoleCalls.find(c => c.input.action === 'save')
  check(saveNew?.input.role.avatarId === 'starfish', 'new role should save picked avatar starfish')
  check(query('.ar-list-items .ar-item[data-active="true"]')?.dataset.avatar === 'starfish', 'new role row should show starfish')

  // Verify English i18n, dark theme contrast, and narrow layout bounds with no horizontal overflow.
  await setLocale('en')
  const enAvatarHelp = query('#agentRoleAvatarHelp')?.textContent || ''
  check(enAvatarHelp.includes('duplicates') && enAvatarHelp.includes('future tasks'), 'missing English avatar help text: ' + enAvatarHelp)
  check(query('.ar-avatar-option[data-avatar="headphones"] .ar-avatar-name')?.textContent === 'Headphones', 'English avatar label mismatch')
  assertDistinctTheme('light')
  assertDistinctTheme('dark')
  assertAvatarPickerBounds('en-wide')

  const panelEl = query('.prefs-body > [data-panel="agentRoles"]')
  const prevWidth = panelEl.style.width
  const prevMaxWidth = panelEl.style.maxWidth
  panelEl.style.width = '360px'
  panelEl.style.maxWidth = '360px'
  await settle(4)
  assertAvatarPickerBounds('en-narrow-360')
  await setLocale('zh-CN')
  assertAvatarPickerBounds('zh-narrow-360')
  panelEl.style.width = prevWidth
  panelEl.style.maxWidth = prevMaxWidth

  return true
})()
