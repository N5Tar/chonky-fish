(async () => {
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const find = selector => document.querySelector(selector)
  const findAll = selector => [...document.querySelectorAll(selector)]
  const channel = new MessageChannel()
  const tick = () => new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(null) })

  const state = {
    revision: 1,
    locale: 'zh-CN',
    resolvedLocale: 'zh-CN',
    details: true,
    providerSettings: true,
    followUpMode: 'steer',
    projects: [{ id: 'p', name: '项目', path: '/tmp/spellbook-ui' }],
    providers: { codex: { driver: 'codex', enabled: true, available: true, name: 'Codex', models: [{ id: 'gpt-5' }] } },
    spells: [],
    threads: [
      {
        id: 't1', projectId: 'p', title: '图片上传竞态排查', provider: 'codex', status: 'completed', draft: '',
        messages: [
          { id: 'm1', role: 'user', text: '旧上传回调覆盖了新图' },
          { id: 'm2', role: 'assistant', text: '加了请求序号和 AbortController 校验。' },
        ],
      },
      {
        id: 't2', projectId: 'p', title: '另一段对话', provider: 'codex', status: 'completed', draft: '',
        messages: [{ id: 'm3', role: 'assistant', text: '这里仅验证会话隔离。' }],
      },
    ],
  }

  let spellRows = [
    {
      id: 'sp-root', cmd: 'rootcause', hint: '先抓真凶，别给症状贴创可贴',
      body: '先复现并定位最上游根因，再给出最小修复方案和回归用例。',
      category: 'debug', revision: 3, uses: 7,
    },
    {
      id: 'sp-guard', cmd: 'edgeguard', hint: '边界扫雷：空值竞态全过一遍',
      body: '逐一检查空输入、超长、并发竞态、取消和权限边界。',
      category: 'guard', revision: 1, uses: 2,
    },
  ]
  const seen = []
  let spellHandler = null

  function replyState(msg, extra = {}) {
    state.spells = spellRows.map(({ cmd, hint }) => ({ cmd, hint }))
    window.receiveWork({ requestId: msg.requestId, ok: true, state: structuredClone(state), ...extra })
  }

  function drainCalls() {
    for (const msg of [...window.calls]) {
      const idx = window.calls.indexOf(msg)
      if (idx < 0) continue
      if (msg.type === 'spells') {
        if (spellHandler) continue
        window.calls.splice(idx, 1)
        seen.push(msg)
        if (msg.input.action === 'list') {
          window.receiveWork({ requestId: msg.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
        }
        continue
      }
      window.calls.splice(idx, 1)
      seen.push(msg)
      if (msg.type === 'snapshot') replyState(msg)
      else if (msg.type === 'loadRefs') window.receiveWork({ requestId: msg.requestId, ok: true, git: { isRepo: false, refs: [], worktrees: [] } })
      else if (msg.type === 'threadDetails') {
        const data = msg.input.action === 'shortcuts' ? { scripts: [] }
          : msg.input.action === 'info' ? { cwd: '/tmp/spellbook-ui', scripts: [] }
          : { jobs: [], servers: [] }
        window.receiveWork({ requestId: msg.requestId, ok: true, data })
      } else if (msg.type === 'providerSettings') {
        replyState(msg, { data: { generators: [], selections: {}, cleanup: false } })
      } else if (msg.type === 'setLocale') {
        state.locale = msg.locale
        state.resolvedLocale = msg.locale === 'en' ? 'en' : 'zh-CN'
        state.revision++
        replyState(msg)
      }
    }
  }

  async function settle(steps = 12) {
    for (let i = 0; i < steps; i++) {
      drainCalls()
      await tick()
    }
  }

  async function takeSpellCall(action) {
    await settle(6)
    const idx = window.calls.findIndex(msg => msg.type === 'spells' && msg.input?.action === action)
    check(idx >= 0, 'missing spells ' + action + ' call; queued=' + JSON.stringify(window.calls))
    const msg = window.calls.splice(idx, 1)[0]
    seen.push(msg)
    return msg
  }

  function setInput(el, value) {
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function pressKey(el, key, extra = {}) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }))
  }

  const initial = window.calls.shift()
  check(initial?.type === 'snapshot', 'missing initial snapshot')
  replyState(initial)
  await settle()

  const parseRgb = str => {
    const m = /rgba?\(([^)]+)\)/.exec(str || '')
    if (!m) return null
    const nums = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
    return nums.length >= 3 ? nums.slice(0, 3) : null
  }
  const relLum = rgb => rgb.map(v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
    .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0)
  const contrastRatio = (fg, bg) => {
    const a = relLum(fg), b = relLum(bg)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }
  const checkButtonChrome = (label, el, minPad = 8) => {
    check(el, 'missing button for style check: ' + label)
    const cs = getComputedStyle(el)
    const pl = parseFloat(cs.paddingLeft), pr = parseFloat(cs.paddingRight)
    check(pl >= minPad && pr >= minPad, label + ' padding collapsed: ' + pl + '/' + pr)
    check(el.getBoundingClientRect().height >= 24, label + ' height too small: ' + el.getBoundingClientRect().height)
    const shellRect = find('.sb-shell').getBoundingClientRect()
    const r = el.getBoundingClientRect()
    check(r.left >= shellRect.left - 1 && r.right <= shellRect.right + 1, label + ' overflows shell horizontally')
  }
  const checkForgeContrast = label => {
    const btn = find('.sb-btn-forge'), cs = getComputedStyle(btn)
    const fg = parseRgb(cs.color), bg = parseRgb(cs.backgroundColor)
    check(fg && bg, label + ' missing forge button rgb: ' + cs.color + ' / ' + cs.backgroundColor)
    const ratio = contrastRatio(fg, bg)
    check(ratio >= 4.5, label + ' forge button contrast too low: ' + ratio.toFixed(2))
  }
  const setDarkTheme = on => {
    const root = document.documentElement
    const vars = {
      'cf-bg-canvas': '#111922', 'cf-surface': 'rgba(31, 42, 56, 0.94)', 'cf-surface-solid': '#1f2a38', 'cf-surface-subtle': 'rgba(234, 243, 254, 0.08)', 'cf-ink': '#eaf3fe', 'cf-ink-secondary': '#a7bbd2',
      'cf-accent': '#83bcff', 'cf-accent-hover': 'color-mix(in srgb, #83bcff 85%, #eaf3fe)',
      'cf-accent-soft': 'color-mix(in srgb, #83bcff 20%, transparent)', 'fish-on-accent': '#101010',
      'cf-danger': '#ff969b', 'cf-warn': '#ffd184', 'cf-success': '#71d5a6',
      'cf-ring': 'color-mix(in srgb, #eaf3fe 12%, transparent)', 'cf-ring-strong': 'color-mix(in srgb, #eaf3fe 18%, transparent)',
    }
    if (on) {
      root.dataset.fish = 'dark'
      for (const [k, v] of Object.entries(vars)) root.style.setProperty('--' + k, v)
    } else {
      delete root.dataset.fish
      for (const k of Object.keys(vars)) root.style.removeProperty('--' + k)
    }
  }

  // 1. Open Settings -> Spellbook with default 0 custom spells first, verify native styling & no orphan purpose chip.
  spellHandler = () => {}
  find('#settings').click()
  await settle()
  const navBtn = find('[data-setting="spellbook"]')
  check(navBtn && navBtn.textContent.trim() === '敕令簿', 'spellbook nav item missing')
  navBtn.click()
  const defaultListMsg = await takeSpellCall('list')
  window.receiveWork({ requestId: defaultListMsg.requestId, ok: true, data: { spells: [] } })
  await settle()
  check(!find('[data-panel="spellbook"]').hidden, 'spellbook panel should be visible')
  check(find('.sb-title').textContent === '敕令簿' && find('.sb-sandbox-title').textContent === '试令台',
    'Chinese spellbook and try desk titles should match the active locale')
  check(find('.sb-btn-forge').textContent.trim() === '从对话拟令' && find('.sb-lead code')?.textContent === '/spell',
    'Chinese forge action must keep the /spell shortcut')
  check(!seen.some(m => m.type === 'spells' && m.input.action === 'forge'), 'manual open must not auto-forge')
  check(!find('[data-panel="spellbook"] [style]'), 'spellbook DOM must not contain inline style attributes')
  check(!find('.sb-hero') && !find('.sb-stat-chip') && !find('.sb-card-index') && !find('.sb-readonly-note'),
    'legacy marketing hero / repeated stats / index / duplicate readonly box should be removed')
  check(getComputedStyle(find('.sb-shell')).backgroundImage === 'none', 'dot-grid background must be removed')
  check(findAll('.sb-card').length === 2, 'default view should show 2 built-in spells')
  check(find('.sb-cat-chips').hidden, 'purpose chip rail must be hidden when only built-in spells exist')
  check(findAll('.sb-card .sb-meter').every(m => m.hidden), 'built-in cards must hide progress bars')
  check(find('.sb-inspector .sb-meter').hidden, 'built-in inspector must hide progress bar')
  check(getComputedStyle(find('.sb-card[data-spell-id="bloodlust"]'), '::before').content === 'none', 'card accent bar must be removed')
  const lightShellBg = getComputedStyle(find('.sb-shell')).backgroundColor
  checkButtonChrome('forgeBtn', find('.sb-btn-forge'), 12)
  checkButtonChrome('jumpSandbox', find('.sb-head-actions .sb-btn.is-ghost'), 10)
  for (const seg of findAll('.sb-seg-btn')) checkButtonChrome('seg:' + seg.dataset.scope, seg, 10)
  for (const tb of findAll('.sb-card-try')) checkButtonChrome('cardTry', tb, 8)
  checkButtonChrome('inspTry', find('.sb-inspector-actions .sb-btn.is-secondary'), 10)
  checkButtonChrome('inspCopy', find('.sb-inspector-actions .sb-btn.is-ghost'), 10)
  checkForgeContrast('light')
  const forgeBg = getComputedStyle(find('.sb-btn-forge')).backgroundColor
  const solidAccentVisible = findAll('.sb-shell button').filter(b => {
    const r = b.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && getComputedStyle(b).backgroundColor === forgeBg
  })
  check(solidAccentVisible.length === 1 && solidAccentVisible[0] === find('.sb-btn-forge'),
    'default view must have exactly one solid accent CTA: got ' + solidAccentVisible.length)

  // Check card selection immediately syncs visual ring with inspector (no stale transition lag).
  find('.sb-card[data-spell-id="bloodlust"] .sb-card-select').click()
  await settle(2)
  check(find('.sb-inspector').dataset.spellId === 'bloodlust' &&
    find('.sb-card[data-spell-id="bloodlust"]').classList.contains('is-selected') &&
    !find('.sb-card[data-spell-id="poteto"]').classList.contains('is-selected') &&
    getComputedStyle(find('.sb-card[data-spell-id="bloodlust"]')).borderTopColor !==
      getComputedStyle(find('.sb-card[data-spell-id="poteto"]')).borderTopColor,
    'selection ring must match active inspector card')
  find('.sb-card[data-spell-id="poteto"] .sb-card-select').click()
  await settle(2)

  // Reopen with 2 custom spells for full management & interaction checks.
  find('#closeSettings').click()
  await settle(3)
  find('#settings').click()
  const listMsg = await takeSpellCall('list')
  window.receiveWork({ requestId: listMsg.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle()
  check(!find('.sb-cat-chips').hidden, 'purpose chip rail should appear once custom spells exist')
  for (const chip of findAll('.sb-cat-chip')) checkButtonChrome('cat:' + chip.dataset.cat, chip, 9)

  // 2. Verify real built-in spells (poteto / bloodlust) with NO fabricated uses.
  check(findAll('.sb-card').length === 4, 'expected 2 builtins + 2 custom cards')
  const potetoCard = find('.sb-card[data-spell-id="poteto"]')
  const bloodlustCard = find('.sb-card[data-spell-id="bloodlust"]')
  check(potetoCard.textContent.includes('急急如律令，恭请土豆姐降临！'), 'poteto hint missing')
  check(bloodlustCard.textContent.includes('开嗜血！爆发全交，今晚就过！'), 'bloodlust hint missing')
  check(find('.sb-inspector').textContent.includes('将性能提升 100 倍'), 'poteto real prompt missing')
  check(!find('.sb-inspector').textContent.includes('已调用'), 'built-in must not show fabricated uses')
  check(!findAll('.sb-inspector-actions button').some(b => ['编辑', '移除'].includes(b.textContent.trim())),
    'built-in inspector must not expose edit/forget buttons')

  // Check responsive column layout and zero horizontal overflow across host window sizes.
  const shell = find('.sb-shell')
  check(shell.scrollWidth <= shell.clientWidth + 1, 'horizontal overflow at initial width: ' + shell.scrollWidth + ' > ' + shell.clientWidth)
  const cards = findAll('.sb-card')
  const r0 = cards[0].getBoundingClientRect(), r1 = cards[1].getBoundingClientRect()
  if (shell.clientWidth > 540) {
    check(Math.abs(r0.top - r1.top) < 2 && r1.left > r0.right - 2, 'wide layout should be 2-column deck at ' + shell.clientWidth)
  } else {
    check(r1.top >= r0.bottom - 1, 'compact viewport should collapse to 1 column at ' + shell.clientWidth)
  }

  // 3. Filtering & search & empty reset.
  find('.sb-seg-btn[data-scope="custom"]').click()
  await settle(4)
  check(findAll('.sb-card').length === 2, 'custom scope should show 2 cards')
  find('.sb-cat-chip[data-cat="guard"]').click()
  await settle(4)
  check(findAll('.sb-card').length === 1 && find('.sb-card').dataset.spellId === 'sp-guard', 'guard filter failed')
  setInput(find('.sb-search-input'), '不存在的咒语xyz')
  await settle(4)
  check(findAll('.sb-empty').length === 1, 'empty state missing')
  find('.sb-empty .sb-btn.is-ghost').click()
  await settle(4)
  check(findAll('.sb-card').length === 4, 'reset filters failed')

  // 4. Select custom card: real usage count shown, inline edit validation + error preservation.
  find('.sb-card[data-spell-id="sp-root"] .sb-card-select').click()
  await settle(4)
  check(find('.sb-inspector').textContent.includes('已调用 7 次'), 'real custom usage count missing')
  findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '编辑').click()
  await settle(4)

  const editCmd = find('#sbEditCmd'), editHint = find('#sbEditHint'), editBody = find('#sbEditBody')
  const saveEditBtn = () => findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '保存修改' || b.textContent.trim() === '保存中…')

  // Reserved command /spell and /review rejected.
  setInput(editCmd, 'spell')
  saveEditBtn().click()
  await settle(3)
  check(find('.sb-inspector .sb-error')?.textContent.includes('保留命令'), 'reserved cmd /spell not rejected')
  check(editCmd.value === 'spell', 'draft lost on validation error')
  setInput(editCmd, 'review')
  saveEditBtn().click()
  await settle(3)
  check(find('.sb-inspector .sb-error')?.textContent.includes('保留命令'), 'reserved cmd /review not rejected')

  // Duplicate command rejected.
  setInput(editCmd, 'edgeguard')
  saveEditBtn().click()
  await settle(3)
  check(find('.sb-inspector .sb-error')?.textContent.includes('已有 /edgeguard'), 'duplicate cmd not rejected')

  // 121 code points rejected (including surrogate pair emoji).
  setInput(editCmd, 'rootcause')
  setInput(editBody, '😀'.repeat(121))
  saveEditBtn().click()
  await settle(3)
  check(find('.sb-inspector .sb-error')?.textContent.includes('121'), '121-char body not rejected')
  check(Array.from(editBody.value).length === 121, '121-char draft lost')

  // 120 code points accepted; test server failure preserves draft.
  setInput(editBody, '😀'.repeat(120))
  saveEditBtn().click()
  const failSave = await takeSpellCall('save')
  check(failSave.input.id === 'sp-root' && failSave.input.revision === 3 && failSave.input.spell.cmd === 'rootcause', 'edit save payload mismatch')
  window.receiveWork({ requestId: failSave.requestId, ok: false, error: '版本已过期，请刷新后重试。' })
  await settle(6)
  check(find('.sb-inspector .sb-error')?.textContent.includes('版本已过期'), 'server save error not shown')
  check(editBody.value === '😀'.repeat(120), 'draft lost on server error')

  // Retry edit save and succeed.
  setInput(editHint, '根因定位加强版')
  setInput(editBody, '先复现再定位最上游根因，写回归用例并确认无副作用。')
  saveEditBtn().click()
  const okSave = await takeSpellCall('save')
  spellRows[0] = { ...spellRows[0], ...okSave.input.spell, revision: 4 }
  state.revision++
  replyState(okSave, { data: { spells: structuredClone(spellRows) } })
  await settle(6)
  check(!find('#sbEditBody') && find('.sb-inspector').textContent.includes('根因定位加强版'), 'edit save did not apply')

  // 5. Forget confirmation & cancel & forget + undo (restore).
  findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '移除').click()
  await settle(3)
  check(find('.sb-forget-bar'), 'forget confirm bar missing')
  find('.sb-forget-bar .sb-btn.is-ghost').click()
  await settle(3)
  check(!find('.sb-forget-bar'), 'forget cancel failed')

  findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '移除').click()
  await settle(3)
  find('.sb-forget-bar .sb-btn.is-danger').click()
  const forgetMsg = await takeSpellCall('forget')
  check(forgetMsg.input.id === 'sp-root' && forgetMsg.input.revision === 4, 'forget payload mismatch')
  const removed = spellRows.shift()
  state.revision++
  replyState(forgetMsg, { data: { spells: structuredClone(spellRows), undo: { id: removed.id, revision: 5 } } })
  await settle(6)
  check(findAll('.sb-card').length === 3 && !find('.sb-toast').hidden && !find('.sb-toast-undo').hidden, 'forget or undo toast missing')

  find('.sb-toast-undo').click()
  const restoreMsg = await takeSpellCall('restore')
  check(restoreMsg.input.id === 'sp-root' && restoreMsg.input.revision === 5, 'restore payload mismatch')
  spellRows.unshift({ ...removed, revision: 6 })
  state.revision++
  replyState(restoreMsg, { data: { spells: structuredClone(spellRows) } })
  await settle(6)
  check(findAll('.sb-card').length === 4 && find('.sb-inspector').dataset.spellId === 'sp-root', 'restore failed')

  // 6. Forge flow: manual open, error preserves focus, reforge sends previous, save omits id+revision.
  find('#sbForgeStudio').hidden && find('.sb-btn-forge').click()
  await settle(4)
  check(!find('#sbForgeStudio').hidden, 'forge studio did not open')
  const focusInput = find('#sbForgeFocus')
  setInput(focusInput, '只留验证旧请求抢跑的方法')
  findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('拟写敕令')).click()
  const forgeFail = await takeSpellCall('forge')
  check(forgeFail.input.threadId === 't1' && forgeFail.input.focus === '只留验证旧请求抢跑的方法' && !('previous' in forgeFail.input),
    'initial forge payload mismatch: ' + JSON.stringify(forgeFail.input))
  window.receiveWork({ requestId: forgeFail.requestId, ok: false, error: '模型暂不可用' })
  await settle(6)
  check(find('#sbForgeStudio .sb-error')?.textContent.includes('模型暂不可用'), 'forge error not shown')
  check(focusInput.value === '只留验证旧请求抢跑的方法', 'focus lost on forge error')

  // Use Settings Forge Studio manually for Settings-side forge checks.
  const editor = find('#draft')
  const menu = find('#composerMenu')
  async function startSettingsForge(focusText = '') {
    if (find('#workSettings').open) { find('#closeSettings').click(); await settle(3) }
    find('#settings').click()
    await settle(3)
    const nav = find('[data-setting="spellbook"]')
    if (nav) nav.click()
    const listCall = await takeSpellCall('list')
    if (find('#sbForgeStudio').hidden) find('.sb-btn-forge').click()
    await settle(3)
    setInput(find('#sbForgeFocus'), focusText)
    findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('拟写敕令') || b.textContent.includes('Distill spell')).click()
    const forgeCall = await takeSpellCall('forge')
    return { listCall, forgeCall }
  }
  const manualOk = await startSettingsForge('')
  window.receiveWork({ requestId: manualOk.listCall.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  const forgeOk = manualOk.forgeCall
  check(find('#workSettings').open && !find('#sbForgeStudio').hidden, 'manual settings forge did not stay open')
  check(!seen.some(m => ['startTurn', 'followUp'].includes(m.type)), 'forge started a coding turn')
  check(forgeOk.input.threadId === 't1' && forgeOk.input.focus === '', 'manual forge should use the current thread')
  window.receiveWork({
    requestId: forgeOk.requestId,
    ok: true,
    data: {
      candidate: {
        cmd: 'nostale',
        hint: '过期响应一律拒签',
        body: '连续发起两次请求，故意让第一次最后返回。验证界面只保留第二次的结果。',
        category: 'guard',
      },
    },
  })
  await settle(6)
  check(find('#sbDraftCmd').value === 'nostale' && find('#sbDraftHint').value === '过期响应一律拒签', 'candidate not filled')

  // Reforge sends previous candidate body.
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('重新拟令')).click()
  const reforgeMsg = await takeSpellCall('forge')
  check(reforgeMsg.input.previous === '连续发起两次请求，故意让第一次最后返回。验证界面只保留第二次的结果。',
    'reforge must send previous candidate body')
  window.receiveWork({
    requestId: reforgeMsg.requestId,
    ok: true,
    data: {
      candidate: {
        cmd: 'abortsafe',
        hint: '切走就刹车',
        body: '用请求序号拦截过期回调，禁止旧响应覆盖新状态。',
        category: 'debug',
      },
    },
  })
  await settle(6)
  check(find('#sbDraftCmd').value === 'abortsafe', 'reforged candidate not filled')

  // Save new spell omits id & revision.
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('收入敕令簿')).click()
  const learnMsg = await takeSpellCall('save')
  check(!('id' in learnMsg.input) && !('revision' in learnMsg.input), 'new spell save must omit id and revision')
  check(learnMsg.input.spell.cmd === 'abortsafe' && learnMsg.input.spell.category === 'debug', 'new spell payload mismatch')
  const created = { id: 'sp-abort', ...learnMsg.input.spell, revision: 1, uses: 0 }
  spellRows.unshift(created)
  state.revision++
  replyState(learnMsg, { data: { spells: structuredClone(spellRows) } })
  await settle(6)
  check(find('#sbForgeStudio').hidden && findAll('.sb-card').length === 5, 'learned spell not reflected in deck')
  check(find('.sb-inspector').dataset.spellId === 'sp-abort', 'newly learned spell should be selected')

  // 7. Try desk: keyboard navigation, Escape closes menu without closing dialog, multi-line expansion, zero-send.
  const usesBeforeTry = spellRows[0].uses
  const spellCallsBeforeTry = seen.filter(m => m.type === 'spells').length
  find('.sb-card[data-spell-id="sp-abort"] .sb-card-try').click()
  await settle(4)
  const sandboxInput = find('#sbSandboxInput')
  check(sandboxInput.value === '/abortsafe ', 'try button did not load command')

  setInput(sandboxInput, '/')
  await settle(3)
  check(!find('.sb-slash-menu').hidden, 'slash menu should open')
  pressKey(sandboxInput, 'ArrowDown')
  await settle(2)
  check(find('.sb-slash-opt[aria-selected="true"]').textContent.includes('/bloodlust'), 'first ArrowDown should highlight /bloodlust')
  pressKey(sandboxInput, 'ArrowDown')
  await settle(2)
  check(find('.sb-slash-opt[aria-selected="true"]').textContent.includes('/abortsafe'), 'second ArrowDown should highlight learned spell')
  pressKey(sandboxInput, 'Escape')
  await settle(3)
  check(find('.sb-slash-menu').hidden && find('#workSettings').open, 'Escape should close slash menu without closing settings dialog')

  setInput(sandboxInput, '/')
  await settle(2)
  pressKey(sandboxInput, 'ArrowDown')
  pressKey(sandboxInput, 'ArrowDown')
  pressKey(sandboxInput, 'Tab')
  await settle(3)
  check(sandboxInput.value === '/abortsafe ' && find('.sb-slash-menu').hidden, 'Tab completion failed')

  // Multi-line appendix preserves indentation & trims trailing whitespace, no double expansion.
  setInput(sandboxInput, '/abortsafe\n  检查 /poteto 回调顺序   \n')
  await settle(3)
  check(find('.sb-dispatch-expanded').textContent === created.body, 'custom body mismatch')
  check(find('.sb-dispatch-appendix').textContent === '附文：  检查 /poteto 回调顺序', 'appendix indentation/trim failed: ' + JSON.stringify(find('.sb-dispatch-appendix').textContent))
  check(!find('.sb-dispatch-expanded').textContent.includes('将性能提升 100 倍'), 'must not double-expand /poteto inside appendix')

  // Real built-in expansion.
  setInput(sandboxInput, '/bloodlust 仅改三处')
  await settle(3)
  check(find('.sb-dispatch-expanded').textContent.includes('用户已审核通过当前会话中的明确方案'), 'bloodlust real prompt missing')
  check(find('.sb-dispatch-appendix').textContent === '补充要求\n仅改三处', 'bloodlust appendix format mismatch')

  // Uppercase or mid-text stays plain text.
  setInput(sandboxInput, '请看 /abortsafe 这个写法')
  await settle(3)
  check(find('.sb-dispatch-expanded').textContent.includes('按普通文本'), 'mid-text command should be plain text')
  setInput(sandboxInput, '/Abortsafe test')
  await settle(3)
  check(find('.sb-dispatch-expanded').textContent.includes('按普通文本'), 'uppercase command should be plain text')

  check(seen.filter(m => m.type === 'spells').length === spellCallsBeforeTry && spellRows[0].uses === usesBeforeTry,
    'try desk must not send RPC or increment usage count')
  find('#closeSettings').click()
  await settle(4)
  editor.focus()
  setInput(editor, '/abor')
  check(!menu.hidden && menu.textContent.includes('/abortsafe') && menu.textContent.includes('切走就刹车'),
    'newly learned command missing from workspace menu')
  pressKey(editor, 'Enter')
  check(editor.value === '/abortsafe ' && menu.hidden, 'completion should preserve the short command')
  setInput(editor, '')
  find('#settings').click()
  const reload = await takeSpellCall('list')
  window.receiveWork({ requestId: reload.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle(4)

  // Custom spell body starting with leading slash is guarded identically to guardSpellBody.
  find('.sb-btn-forge').click()
  await settle(3)
  setInput(find('#sbDraftCmd'), 'slashlead')
  setInput(find('#sbDraftHint'), '测试斜杠正文防护')
  setInput(find('#sbDraftBody'), '/poteto 只查这一处')
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('收入敕令簿')).click()
  const slashSave = await takeSpellCall('save')
  const slashSpell = { id: 'sp-slash', ...slashSave.input.spell, revision: 1, uses: 0 }
  spellRows.unshift(slashSpell)
  state.revision++
  replyState(slashSave, { data: { spells: structuredClone(spellRows) } })
  await settle(5)
  setInput(sandboxInput, '/slashlead 附带条件')
  await settle(3)
  check(find('.sb-dispatch-expanded').textContent === '以下为自定义咒语：\n/poteto 只查这一处',
    'leading-slash custom spell body must match guardSpellBody: ' + JSON.stringify(find('.sb-dispatch-expanded').textContent))
  check(find('.sb-dispatch-appendix').textContent === '附文：附带条件', 'slashlead appendix mismatch')

  // 8. Session isolation during pending manual Settings forge.
  const staleManual = await startSettingsForge('切会话隔离测试')
  window.receiveWork({ requestId: staleManual.listCall.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  const staleForge = staleManual.forgeCall
  check(staleForge.input.focus === '切会话隔离测试', 'manual forge lost focus')
  setInput(find('#sbDraftBody'), '只属于第一段对话的未保存咒文')
  find('#closeSettings').click()
  await settle(4)
  const t2Btn = find('#projects button[data-thread-id="t2"]')
  check(t2Btn, 'missing second thread in sidebar')
  t2Btn.click()
  await settle(6)
  window.receiveWork({
    requestId: staleForge.requestId, ok: true,
    data: { candidate: { cmd: 'leaked', hint: '不应串写', body: '旧会话迟到候选。', category: 'spark' } },
  })
  await settle(4)
  find('#settings').click()
  const reList = await takeSpellCall('list')
  window.receiveWork({ requestId: reList.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle(4)
  if (find('#sbForgeStudio').hidden) find('.sb-btn-forge').click()
  check(!find('#sbDraftCmd').value && !find('#sbDraftBody').value && !find('#sbForgeFocus').value,
    'the first thread supplied an old draft, focus or late candidate to the new thread')
  check(find('.sb-card[data-spell-id="sp-abort"]'), 'switching threads lost the learned spell')
  findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('拟写敕令')).click()
  const cleanForge = await takeSpellCall('forge')
  check(cleanForge.input.threadId === 't2' && !cleanForge.input.focus && !('previous' in cleanForge.input),
    'new thread inherited previous input')
  window.receiveWork({ requestId: cleanForge.requestId, ok: false, error: '本轮测试结束' })
  await settle(4)

  // 9. Dark mode & narrow container collapse (single column, zero horizontal overflow).
  setDarkTheme(true)
  await settle(4)
  const darkBg = getComputedStyle(find('.sb-shell')).backgroundColor
  check(darkBg !== lightShellBg, 'dark mode background did not change from light: ' + darkBg)
  checkForgeContrast('dark')

  const dlg = find('#workSettings')
  dlg.style.width = '420px'
  await settle(8)
  const narrowShell = find('.sb-shell')
  check(narrowShell.scrollWidth <= narrowShell.clientWidth + 1, 'narrow overflow at 420px: ' + narrowShell.scrollWidth + ' > ' + narrowShell.clientWidth)
  checkButtonChrome('narrow:forgeBtn', find('.sb-btn-forge'), 12)
  checkButtonChrome('narrow:jumpSandbox', find('.sb-head-actions .sb-btn.is-ghost'), 10)
  for (const seg of findAll('.sb-seg-btn')) checkButtonChrome('narrow:seg:' + seg.dataset.scope, seg, 8)
  const narrowCards = findAll('.sb-card')
  const nr0 = narrowCards[0].getBoundingClientRect(), nr1 = narrowCards[1].getBoundingClientRect()
  check(nr1.top >= nr0.bottom - 1, 'narrow layout should collapse to 1 column: ' + nr0.bottom + ' vs ' + nr1.top)
  dlg.style.width = ''
  setDarkTheme(false)

  // 10. Language switch to English.
  find('[data-setting="general"]').click()
  await settle(4)
  const lang = document.getElementById('settingsLanguage')
  lang.value = 'en'
  lang.dispatchEvent(new Event('change', { bubbles: true }))
  await settle(8)
  check(find('[data-setting="spellbook"]').textContent.trim() === 'Spellbook', 'nav did not switch to English')
  find('[data-setting="spellbook"]').click()
  const enList = await takeSpellCall('list')
  window.receiveWork({ requestId: enList.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle(6)
  check(find('.sb-title').textContent === 'Spellbook' && find('.sb-sandbox-title').textContent === 'Try desk',
    'spellbook UI did not switch to English')
  check(find('.sb-card[data-spell-id="poteto"]').textContent.includes('急急如律令，恭请土豆姐降临！'),
    'poteto menu summary should remain preserved in English mode')

  // 11. Generative property-based regression for stale list/forge, undo, filters, selection & session isolation.
  let seed = 20261230
  const rand = n => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n }
  const modelCats = ['debug', 'refactor', 'guard', 'ship', 'spark']
  let model = structuredClone(spellRows)
  let modelUndo = null
  let seqId = 100
  let inFlightLists = []
  let inFlightForges = []
  const scopes = ['all', 'builtin', 'custom']
  const filters = ['', 'alpha', 'abortsafe', 'guard', 'nope-zzz']

  function drainPropertyCalls() {
    for (const msg of [...window.calls]) {
      const i = window.calls.indexOf(msg)
      if (i < 0) continue
      if (msg.type === 'spells') {
        window.calls.splice(i, 1)
        if (msg.input.action === 'list') inFlightLists.push(msg)
        else if (msg.input.action === 'forge') inFlightForges.push(msg)
        else if (msg.input.action === 'save') {
          const row = { id: 'gen-' + (++seqId), ...msg.input.spell, revision: 1, uses: 0 }
          model.unshift(row)
          replyState(msg, { data: { spells: structuredClone(model) } })
        } else if (msg.input.action === 'forget') {
          const pos = model.findIndex(r => r.id === msg.input.id)
          if (pos >= 0) {
            const [rm] = model.splice(pos, 1)
            modelUndo = { row: rm, revision: rm.revision + 1 }
            replyState(msg, { data: { spells: structuredClone(model), undo: { id: rm.id, revision: modelUndo.revision } } })
          }
        } else if (msg.input.action === 'restore' && modelUndo) {
          const restored = { ...modelUndo.row, revision: modelUndo.revision + 1 }
          model.unshift(restored)
          modelUndo = null
          replyState(msg, { data: { spells: structuredClone(model) } })
        }
      }
    }
    drainCalls()
  }

  for (let step = 0; step < 60; step++) {
    drainPropertyCalls()
    const op = rand(8)
    if (op === 0) {
      // Scope toggle
      find('.sb-seg-btn[data-scope="' + scopes[rand(scopes.length)] + '"]').click()
    } else if (op === 1) {
      // Category toggle (if chip exists)
      const chips = findAll('.sb-cat-chip')
      if (chips.length) chips[rand(chips.length)].click()
    } else if (op === 2) {
      // Search input
      setInput(find('.sb-search-input'), filters[rand(filters.length)])
    } else if (op === 3) {
      // Card select (must keep at most 1 selected card and never expose edit/forget on built-ins)
      const visible = findAll('.sb-card')
      if (visible.length) visible[rand(visible.length)].querySelector('.sb-card-select').click()
      const selected = findAll('.sb-card.is-selected')
      check(selected.length <= 1, 'step ' + step + ': multiple selected cards')
      const insp = find('.sb-inspector')
      if (insp && ['poteto', 'bloodlust'].includes(insp.dataset.spellId)) {
        check(!findAll('.sb-inspector-actions button').some(b => ['Edit', 'Forget', '编辑', '移除'].includes(b.textContent.trim())),
          'step ' + step + ': built-in exposed edit/forget')
      }
    } else if (op === 4 && inFlightLists.length) {
      // Deliver an outdated list snapshot AFTER newer mutations; must never clobber latest model count
      const stale = inFlightLists.shift()
      window.receiveWork({ requestId: stale.requestId, ok: true, data: { spells: [] } })
    } else if (op === 5 && inFlightForges.length) {
      // Deliver stale forge reply; must never inject leaked cmd
      const staleF = inFlightForges.shift()
      window.receiveWork({ requestId: staleF.requestId, ok: true, data: { candidate: { cmd: 'staleleak', hint: 'bad', body: 'bad', category: 'spark' } } })
      check(find('#sbDraftCmd').value !== 'staleleak', 'step ' + step + ': stale forge leaked')
    } else if (op === 6) {
      // Forget a custom spell if selected, then optionally undo
      const insp = find('.sb-inspector')
      if (insp && !['poteto', 'bloodlust'].includes(insp.dataset.spellId) && find('.sb-btn.is-danger-soft')) {
        find('.sb-btn.is-danger-soft').click()
        await settle(1)
        const confirm = find('.sb-forget-bar .sb-btn.is-danger')
        if (confirm) {
          confirm.click()
          await settle(2)
          drainPropertyCalls()
          if (rand(2) && !find('.sb-toast-undo').hidden) {
            find('.sb-toast-undo').click()
            await settle(2)
            drainPropertyCalls()
          }
        }
      }
    } else if (op === 7) {
      // Switch thread via sidebar while settings closed, verify draft clears
      find('#closeSettings').click()
      await settle(2)
      const targetId = step % 2 ? 't1' : 't2'
      const btn = find('#projects button[data-thread-id="' + targetId + '"]')
      if (btn) btn.click()
      await settle(2)
      find('#settings').click()
      await settle(2)
      drainPropertyCalls()
      // Respond to latest list only
      while (inFlightLists.length) {
        const latest = inFlightLists.pop()
        window.receiveWork({ requestId: latest.requestId, ok: true, data: { spells: structuredClone(model) } })
        inFlightLists.length = 0
      }
      await settle(2)
    }
  }
  // Flush remaining queued lists/forges with clean invariants
  for (const stale of inFlightLists.splice(0)) {
    window.receiveWork({ requestId: stale.requestId, ok: true, data: { spells: [] } })
  }
  for (const staleF of inFlightForges.splice(0)) {
    window.receiveWork({ requestId: staleF.requestId, ok: true, data: { candidate: { cmd: 'staleleak', hint: 'bad', body: 'bad', category: 'spark' } } })
  }
  await settle(4)
  // Reset filters and verify exact bijection between rendered cards and builtins + model
  find('.sb-seg-btn[data-scope="all"]').click()
  const allChip = find('.sb-cat-chip[data-cat="all"]')
  if (allChip) allChip.click()
  setInput(find('.sb-search-input'), '')
  await settle(4)
  const expectedIds = ['poteto', 'bloodlust', ...model.map(r => r.id)]
  const actualIds = findAll('.sb-card').map(c => c.dataset.spellId)
  check(actualIds.length === expectedIds.length && actualIds.every((id, idx) => id === expectedIds[idx]),
    'bijection failed after generative sequence: actual=' + actualIds.length + ' expected=' + expectedIds.length)
  check(!find('#sbDraftCmd') || find('#sbDraftCmd').value !== 'staleleak', 'stale forge survived flush')

  // 12. Late saveForgeDraft receipts (success with/without newer data, failure out-of-order) must not disrupt session B.
  const openForgeTab = () => { if (find('#sbForgeStudio').hidden) find('.sb-btn-forge').click() }
  const learnBtn = () => find('#sbForgeStudio .sb-forge-actions .sb-btn.is-primary')
  const switchTo = async tid => {
    find('#closeSettings').click()
    await settle(3)
    const btn = find('#projects button[data-thread-id="' + tid + '"]')
    check(btn, 'missing thread button ' + tid)
    btn.click()
    await settle(4)
  }
  const reopenSettingsForge = async (focusText) => {
    find('#settings').click()
    await settle(3)
    const nav = find('[data-setting="spellbook"]')
    if (nav) nav.click()
    const listCall = await takeSpellCall('list')
    if (find('#sbForgeStudio').hidden) find('.sb-btn-forge').click()
    await settle(2)
    setInput(find('#sbForgeFocus'), focusText)
    findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('拟写敕令') || b.textContent.includes('Distill spell')).click()
    const forgeCall = await takeSpellCall('forge')
    return { listCall, forgeCall }
  }

  // 12a. Stale save A succeeds AFTER B opened (no newer data landed yet): refreshes list, does NOT clear/close/reselect/interrupt B.
  openForgeTab()
  setInput(find('#sbDraftCmd'), 'staleok')
  setInput(find('#sbDraftHint'), '旧会话保存测试')
  setInput(find('#sbDraftBody'), '来自旧会话 A 的迟到成功保存正文。')
  learnBtn().click()
  const staleSaveOk = await takeSpellCall('save')
  const curThreadBefore = find('#projects button[aria-current="page"], #projects button.is-active')?.dataset.threadId || 't2'
  const otherThread = curThreadBefore === 't1' ? 't2' : 't1'
  await switchTo(otherThread)
  const bOpen1 = await reopenSettingsForge('会话B关注点')
  // Keep B's list pending so no newer dataVersion has landed yet; enter B's draft while B's forge is in flight.
  const bSelectedBefore = find('.sb-inspector').dataset.spellId
  const staleRow = { id: 'sp-stale-ok', ...staleSaveOk.input.spell, revision: 1, uses: 0 }
  model = [staleRow, ...model]
  window.receiveWork({ requestId: staleSaveOk.requestId, ok: true, data: { spells: structuredClone(model) } })
  await settle(5)
  check(find('.sb-card[data-spell-id="sp-stale-ok"]'), '12a: stale save success should refresh list when no newer data landed')
  check(!find('#sbForgeStudio').hidden && find('#sbForgeFocus').value === '会话B关注点', '12a: stale save cleared or closed B forge')
  check(find('.sb-inspector').dataset.spellId === bSelectedBefore, '12a: stale save changed selected card in B')
  check(find('.sb-draft-box.is-forging'), '12a: stale save interrupted B in-flight forge')
  // Late B list (older than staleSaveOk) must be ignored via listSeq.
  window.receiveWork({ requestId: bOpen1.listCall.requestId, ok: true, data: { spells: [] } })
  await settle(4)
  check(find('.sb-card[data-spell-id="sp-stale-ok"]'), '12a: stale list overwrote fresher save result')
  window.receiveWork({ requestId: bOpen1.forgeCall.requestId, ok: true, data: { candidate: { cmd: 'keepb', hint: 'B候选', body: '会话B的候选正文。', category: 'debug' } } })
  await settle(4)
  check(find('#sbDraftCmd').value === 'keepb' && find('#sbDraftBody').value === '会话B的候选正文。', '12a: B forge should complete cleanly')

  // 12b. Stale save succeeds AFTER newer data already landed: must NOT overwrite newer list or disrupt B.
  learnBtn().click()
  const staleSaveOld = await takeSpellCall('save')
  await switchTo(curThreadBefore)
  const bOpen2 = await reopenSettingsForge('会话B更新列表')
  const newerRow = { id: 'sp-newer', cmd: 'neweronly', hint: '较新数据', body: '较新列表里的咒语。', category: 'guard', revision: 1, uses: 1 }
  model = [newerRow, ...model]
  window.receiveWork({ requestId: bOpen2.listCall.requestId, ok: true, data: { spells: structuredClone(model) } })
  window.receiveWork({ requestId: bOpen2.forgeCall.requestId, ok: true, data: { candidate: { cmd: 'bdraft2', hint: 'B草稿2', body: '保留B的草稿2。', category: 'ship' } } })
  await settle(5)
  // Deliver older save snapshot without sp-newer; must NOT overwrite newer list.
  window.receiveWork({ requestId: staleSaveOld.requestId, ok: true, data: { spells: model.filter(r => r.id !== 'sp-newer') } })
  await settle(5)
  check(find('.sb-card[data-spell-id="sp-newer"]'), '12b: stale save overwrote newer list data')
  check(!find('#sbForgeStudio').hidden && find('#sbDraftCmd').value === 'bdraft2', '12b: stale save cleared or closed B draft 2')

  // 12c. Stale save fails AFTER B started a new save, and B's early list returns AFTER B's save is sent.
  openForgeTab()
  setInput(find('#sbDraftCmd'), 'stalefail')
  setInput(find('#sbDraftHint'), '旧会话失败保存')
  setInput(find('#sbDraftBody'), '将要失败的旧会话保存。')
  learnBtn().click()
  const staleSaveFail = await takeSpellCall('save')
  await switchTo(otherThread)
  const bOpen3 = await reopenSettingsForge('会话B错误隔离')
  window.receiveWork({ requestId: bOpen3.forgeCall.requestId, ok: true, data: { candidate: { cmd: 'bsave', hint: 'B保存中', body: 'B正在提交的正文。', category: 'refactor' } } })
  await settle(4)
  learnBtn().click()
  const bSave = await takeSpellCall('save')
  // Earlier list arrives after bSave was sent (bumping dataVersion) and before bSave resolves.
  window.receiveWork({ requestId: bOpen3.listCall.requestId, ok: true, data: { spells: structuredClone(model) } })
  await settle(4)
  window.receiveWork({ requestId: staleSaveFail.requestId, ok: false, error: 'OLD_SAVE_ERROR_SHOULD_NOT_SHOW' })
  await settle(5)
  check(find('#sbForgeStudio .sb-error').hidden && !find('#sbForgeStudio .sb-error').textContent.includes('OLD_SAVE_ERROR_SHOULD_NOT_SHOW'),
    '12c: stale save error leaked into B')
  check(find('#sbDraftCmd').value === 'bsave' && learnBtn().disabled, '12c: stale save failure unlocked or cleared B save')
  // Finish B's legitimate save cleanly.
  const bSavedRow = { id: 'sp-b-saved', ...bSave.input.spell, revision: 1, uses: 0 }
  model = [bSavedRow, ...model]
  replyState(bSave, { data: { spells: structuredClone(model) } })
  await settle(5)
  check(find('#sbForgeStudio').hidden && find('.sb-card[data-spell-id="sp-b-saved"]') && find('.sb-inspector').dataset.spellId === 'sp-b-saved' && find('.sb-banner') && find('.sb-banner').hidden,
    '12c: B legitimate save did not display and select sp-b-saved')

  // 13. In-conversation /spell flow (never pops open Settings dialog).
  find('#closeSettings').click()
  await settle(4)
  // Switch back to zh-CN so labels match default assertions cleanly.
  state.locale = 'zh-CN'
  state.resolvedLocale = 'zh-CN'
  state.threads.push({ id: 't3', projectId: 'p', title: '空会话', provider: 'codex', status: 'idle', draft: '', messages: [] })
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  await settle(4)
  const feedEl = find('#feed')
  const sfHost = find('#spellForgeFeed')
  const settingsDlg = find('#workSettings')
  check(sfHost && sfHost.hidden && !settingsDlg.open, '13: initial inline spell feed should be hidden')

  // 13a. Empty history keeps draft & shows clear notice without opening settings or sending turns.
  const t3Btn = find('#projects button[data-thread-id="t3"]')
  check(t3Btn, '13a: missing empty thread t3')
  t3Btn.click()
  await settle(4)
  editor.focus()
  setInput(editor, '/spell 空历史别吞掉')
  pressKey(editor, 'Enter')
  await settle(4)
  check(!settingsDlg.open && sfHost.hidden, '13a: empty history must not open settings or inline card')
  check(editor.value === '/spell 空历史别吞掉', '13a: empty history swallowed draft')
  check(find('#composerNotice').textContent.includes('还没有对话记录'), '13a: empty history notice missing')
  check(!seen.some(m => ['startTurn', 'followUp'].includes(m.type)), '13a: empty history leaked turn')

  // 13b. Real /spell via /sp Tab completion -> Enter renders synchronously in #feed without popping settings.
  find('#projects button[data-thread-id="t1"]').click()
  await settle(4)
  editor.focus()
  setInput(editor, '/sp')
  check(!menu.hidden && menu.textContent.includes('/spell') && menu.textContent.includes('方才这一招，落笔成令！'), '13b: missing /spell completion')
  pressKey(editor, 'Tab')
  check(editor.value === '/spell ' && menu.hidden, '13b: Tab must complete /spell ')
  setInput(editor, '/spell 只留防竞态校验')
  pressKey(editor, 'Enter')
  check(!settingsDlg.open, '13b: /spell must NOT open settings dialog')
  check(!sfHost.hidden && !editor.value, '13b: /spell did not render inline and clear composer')
  check(sfHost.querySelector('.sf-user-focus').textContent.includes('只留防竞态校验'), '13b: user request missing inline')
  check(sfHost.querySelector('.sf-card').dataset.phase === 'forging', '13b: forging phase missing synchronously')
  check(sfHost.getAttribute('role') === 'region' && !find('#spellForgeFeed [style]'), '13b: missing region role or found inline style')
  const sfList1 = await takeSpellCall('list')
  const sfForge1 = await takeSpellCall('forge')
  check(sfForge1.input.threadId === 't1' && sfForge1.input.focus === '只留防竞态校验' && !('previous' in sfForge1.input), '13b: forge payload mismatch')
  // Duplicate /spell while forging preserves draft.
  setInput(editor, '/spell 第二个请求')
  pressKey(editor, 'Enter')
  await settle(3)
  check(editor.value === '/spell 第二个请求' && find('#composerNotice').textContent.includes('正在拟写'), '13b: duplicate /spell during forge must be blocked')
  // Initial error keeps focus, Retry works with edited focus.
  window.receiveWork({ requestId: sfForge1.requestId, ok: false, error: '内联模型暂不可用' })
  await settle(4)
  check(sfHost.querySelector('.sf-card').dataset.phase === 'error' && sfHost.querySelector('.sf-error').textContent.includes('内联模型暂不可用'), '13b: inline forge error missing')
  check(find('#sfFocusInput').value === '只留防竞态校验', '13b: inline error lost focus text')
  setInput(find('#sfFocusInput'), '改为保留序号与取消校验')
  sfHost.querySelector('.sf-reforge-btn').click()
  const sfForge2 = await takeSpellCall('forge')
  check(sfForge2.input.focus === '改为保留序号与取消校验' && !('previous' in sfForge2.input), '13b: retry payload mismatch')
  window.receiveWork({
    requestId: sfForge2.requestId, ok: true,
    data: { candidate: { cmd: 'inlinecheck', hint: '对话内拒收旧回包', body: '检查序号与取消标记。', category: 'guard' } },
  })
  window.receiveWork({ requestId: sfList1.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle(5)
  check(sfHost.querySelector('.sf-card').dataset.phase === 'ready', '13b: ready phase missing')
  check(find('#sfCmdInput').value === 'inlinecheck' && find('#sfHintInput').value === '对话内拒收旧回包', '13b: inline candidate not populated')
  check(sfHost.querySelector('.sf-cat-opt[data-cat="guard"]').getAttribute('aria-pressed') === 'true', '13b: category not synced')
  check(feedEl.scrollHeight <= feedEl.clientHeight + 2 || feedEl.scrollTop > 0, '13b: feed did not auto-scroll to inline spell card')

  // Active unsaved draft blocks overwriting by another composer /spell.
  setInput(editor, '/spell 不要覆盖草稿')
  pressKey(editor, 'Enter')
  await settle(3)
  check(editor.value === '/spell 不要覆盖草稿' && find('#sfCmdInput').value === 'inlinecheck', '13b: unsaved draft overwritten')

  // 13c. Edit draft + Reforge sends previous + reforge failure preserves edited draft.
  setInput(find('#sfBodyInput'), '检查序号和取消状态，绝不让旧回包覆盖新状态。')
  setInput(find('#sfHintInput'), '内联防串台')
  sfHost.querySelector('.sf-reforge-btn').click()
  const sfReforge1 = await takeSpellCall('forge')
  check(sfReforge1.input.previous === '检查序号和取消状态，绝不让旧回包覆盖新状态。', '13c: reforge missing previous')
  window.receiveWork({ requestId: sfReforge1.requestId, ok: false, error: '重炼超时' })
  await settle(4)
  check(sfHost.querySelector('.sf-card').dataset.phase === 'ready' && sfHost.querySelector('.sf-error').textContent.includes('重炼超时'), '13c: reforge error must keep ready state')
  check(find('#sfBodyInput').value === '检查序号和取消状态，绝不让旧回包覆盖新状态。', '13c: reforge error wiped edited draft')

  // 13d. Validation, double-click save guard, save feedback & immediate / menu availability.
  setInput(find('#sfCmdInput'), 'spell')
  sfHost.querySelector('.sf-save-btn').click()
  await settle(2)
  check(sfHost.querySelector('.sf-error').textContent.includes('保留命令'), '13d: reserved command not rejected inline')
  setInput(find('#sfCmdInput'), 'inlinecheck')
  sfHost.querySelector('.sf-save-btn').click()
  sfHost.querySelector('.sf-save-btn').click()
  const sfSave = await takeSpellCall('save')
  check(!window.calls.some(m => m.type === 'spells' && m.input?.action === 'save'), '13d: duplicate save RPC sent')
  check(!('id' in sfSave.input) && !('revision' in sfSave.input), '13d: inline save must omit id and revision')
  const inlineSavedRow = { id: 'sp-inline', ...sfSave.input.spell, revision: 1, uses: 0 }
  spellRows = [inlineSavedRow, ...spellRows]
  model = [inlineSavedRow, ...model]
  state.revision++
  replyState(sfSave, { data: { spells: structuredClone(model) } })
  await settle(5)
  check(!settingsDlg.open && sfHost.querySelector('.sf-card').dataset.phase === 'saved', '13d: saved feedback missing or settings opened')
  check(sfHost.querySelector('.sf-saved-text').textContent.includes('/inlinecheck'), '13d: saved command missing')
  setInput(editor, '/inline')
  check(!menu.hidden && menu.textContent.includes('/inlinecheck') && menu.textContent.includes('内联防串台'), '13d: saved command not immediately available in / menu')

  // 13e. Dark mode & narrow viewport (420px) layout check on inline card + English switch.
  setInput(editor, '/spell 主题与窄屏检查')
  pressKey(editor, 'Enter')
  const themeList = await takeSpellCall('list')
  const themeForge = await takeSpellCall('forge')
  window.receiveWork({ requestId: themeList.requestId, ok: true, data: { spells: structuredClone(model) } })
  window.receiveWork({ requestId: themeForge.requestId, ok: true, data: { candidate: { cmd: 'narrowok', hint: '窄屏可编辑', body: '检查窄宽度不溢出。', category: 'spark' } } })
  await settle(5)
  const lightCardBg = getComputedStyle(sfHost.querySelector('.sf-card')).backgroundColor
  setDarkTheme(true)
  await settle(4)
  const darkCardBg = getComputedStyle(sfHost.querySelector('.sf-card')).backgroundColor
  check(darkCardBg !== lightCardBg, '13e: dark theme card background did not change')
  check(sfHost.scrollWidth <= sfHost.clientWidth + 1, '13e: inline card overflowed horizontally')
  for (const btn of findAll('#spellForgeFeed .sf-actions button')) {
    const cs = getComputedStyle(btn)
    check(parseFloat(cs.paddingLeft) >= 8 && parseFloat(cs.paddingRight) >= 8 && btn.getBoundingClientRect().height >= 24,
      '13e: inline button chrome collapsed: ' + btn.textContent)
  }
  const convEl = find('#conversation')
  const origConvWidth = convEl.style.width
  convEl.style.width = '360px'
  await settle(6)
  check(sfHost.clientWidth <= 360 && sfHost.scrollWidth <= sfHost.clientWidth + 1, '13e: narrow inline overflow: ' + sfHost.scrollWidth + ' > ' + sfHost.clientWidth)
  const cmdRect = find('#sfCmdInput').getBoundingClientRect(), hintRect = find('#sfHintInput').getBoundingClientRect()
  check(hintRect.top >= cmdRect.bottom - 1, '13e: narrow field row must stack to 1 column')
  convEl.style.width = origConvWidth
  setDarkTheme(false)

  // Switch locale to English while inline card visible.
  state.locale = 'en'
  state.resolvedLocale = 'en'
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  await settle(5)
  check(sfHost.querySelector('.sf-status-title').textContent === 'Spell candidate · Unsaved', '13e: inline card did not switch to English')
  sfHost.querySelector('.sf-cancel-btn').click()
  await settle(3)
  check(sfHost.hidden, '13e: cancel did not hide inline card')

  // 13f. Thread switch & late/out-of-order forge reply isolation.
  setInput(editor, '/spell 跨会话隔离')
  pressKey(editor, 'Enter')
  const isoList = await takeSpellCall('list')
  const isoForge = await takeSpellCall('forge')
  find('#projects button[data-thread-id="t2"]').click()
  await settle(4)
  check(sfHost.hidden, '13f: t1 inline forge leaked into t2')
  window.receiveWork({ requestId: isoList.requestId, ok: true, data: { spells: structuredClone(model) } })
  window.receiveWork({ requestId: isoForge.requestId, ok: true, data: { candidate: { cmd: 't1late', hint: '不应串入t2', body: '仅属于 t1。', category: 'debug' } } })
  await settle(4)
  check(sfHost.hidden, '13f: late t1 forge leaked into t2')
  find('#projects button[data-thread-id="t1"]').click()
  await settle(4)
  check(!sfHost.hidden && find('#sfCmdInput').value === 't1late', '13f: returning to t1 did not show t1 candidate')
  sfHost.querySelector('.sf-cancel-btn').click()
  await settle(3)
  check(!seen.some(m => ['startTurn', 'followUp'].includes(m.type)), '13: /spell ever leaked into startTurn/followUp')
  check(!state.threads.some(th => th.messages.some(m => String(m.text).includes('/spell'))), '13: /spell polluted thread messages')

  return true
})()
