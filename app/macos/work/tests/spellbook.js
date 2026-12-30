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

  // 1. Open Settings -> Spellbook manually: must list, must NOT auto-forge.
  spellHandler = () => {}
  find('#settings').click()
  await settle()
  const navBtn = find('[data-setting="spellbook"]')
  check(navBtn && navBtn.textContent.trim() === '魔法书', 'spellbook nav item missing')
  navBtn.click()
  const listMsg = await takeSpellCall('list')
  window.receiveWork({ requestId: listMsg.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
  await settle()
  check(!find('[data-panel="spellbook"]').hidden, 'spellbook panel should be visible')
  check(!seen.some(m => m.type === 'spells' && m.input.action === 'forge'), 'manual open must not auto-forge')

  // No inline style attributes (strict CSP hygiene).
  check(!find('[data-panel="spellbook"] [style]'), 'spellbook DOM must not contain inline style attributes')

  // 2. Verify real built-in spells (poteto / bloodlust) with NO fabricated uses.
  check(findAll('.sb-card').length === 4, 'expected 2 builtins + 2 custom cards')
  const potetoCard = find('.sb-card[data-spell-id="poteto"]')
  const bloodlustCard = find('.sb-card[data-spell-id="bloodlust"]')
  check(potetoCard.textContent.includes('急急如律令，恭请土豆姐降临！'), 'poteto hint missing')
  check(bloodlustCard.textContent.includes('开嗜血！爆发全交，今晚就过！'), 'bloodlust hint missing')
  check(find('.sb-inspector').textContent.includes('将性能提升 100 倍'), 'poteto real prompt missing')
  check(!find('.sb-inspector').textContent.includes('已施放'), 'built-in must not show fabricated uses')
  check(!findAll('.sb-inspector-actions button').some(b => ['编辑', '遗忘'].includes(b.textContent.trim())),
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
  find('.sb-empty .sb-btn.is-soft').click()
  await settle(4)
  check(findAll('.sb-card').length === 4, 'reset filters failed')

  // 4. Select custom card: real usage count shown, inline edit validation + error preservation.
  find('.sb-card[data-spell-id="sp-root"] .sb-card-select').click()
  await settle(4)
  check(find('.sb-inspector').textContent.includes('已施放 7 次'), 'real custom usage count missing')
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
  findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '遗忘').click()
  await settle(3)
  check(find('.sb-forget-bar'), 'forget confirm bar missing')
  find('.sb-forget-bar .sb-btn.is-soft').click()
  await settle(3)
  check(!find('.sb-forget-bar'), 'forget cancel failed')

  findAll('.sb-inspector-actions button').find(b => b.textContent.trim() === '遗忘').click()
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
  findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('提炼短咒')).click()
  const forgeFail = await takeSpellCall('forge')
  check(forgeFail.input.threadId === 't1' && forgeFail.input.focus === '只留验证旧请求抢跑的方法' && !('previous' in forgeFail.input),
    'initial forge payload mismatch: ' + JSON.stringify(forgeFail.input))
  window.receiveWork({ requestId: forgeFail.requestId, ok: false, error: '模型暂不可用' })
  await settle(6)
  check(find('#sbForgeStudio .sb-error')?.textContent.includes('模型暂不可用'), 'forge error not shown')
  check(focusInput.value === '只留验证旧请求抢跑的方法', 'focus lost on forge error')

  // Use the workspace composer, not the try desk, to retry without a focus.
  const editor = find('#draft')
  const menu = find('#composerMenu')
  async function fromComposer(value) {
    find('#closeSettings').click()
    await settle(4)
    editor.focus()
    setInput(editor, value)
    if (value === '/sp') {
      check(!menu.hidden && menu.textContent.includes('/spell'), 'missing /spell completion')
      pressKey(editor, 'Tab')
      check(editor.value === '/spell ' && menu.hidden, 'Tab must only complete /spell')
    }
    pressKey(editor, 'Enter')
    const list = await takeSpellCall('list')
    window.receiveWork({ requestId: list.requestId, ok: true, data: { spells: structuredClone(spellRows) } })
    const call = await takeSpellCall('forge')
    check(find('#workSettings').open && !find('#sbForgeStudio').hidden && !editor.value, 'composer did not open forge')
    check(!seen.some(m => ['startTurn', 'followUp'].includes(m.type)), 'forge started a coding turn')
    return call
  }
  const forgeOk = await fromComposer('/sp')
  check(forgeOk.input.threadId === 't1' && forgeOk.input.focus === '', 'bare /spell should use the current thread')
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
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('重新炼制')).click()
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
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('习得此咒语')).click()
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
  findAll('#sbForgeStudio .sb-forge-actions button').find(b => b.textContent.includes('习得此咒语')).click()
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

  // 8. Session isolation during pending forge.
  const staleForge = await fromComposer('/spell 切会话隔离测试')
  check(staleForge.input.focus === '切会话隔离测试', 'composer lost /spell focus')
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
  findAll('#sbForgeStudio .sb-forge-col:first-child button').find(b => b.textContent.includes('提炼短咒')).click()
  const cleanForge = await takeSpellCall('forge')
  check(cleanForge.input.threadId === 't2' && !cleanForge.input.focus && !('previous' in cleanForge.input),
    'new thread inherited previous input')
  window.receiveWork({ requestId: cleanForge.requestId, ok: false, error: '本轮测试结束' })
  await settle(4)

  // 9. Dark mode & narrow container collapse (single column, zero horizontal overflow).
  document.documentElement.dataset.fish = 'dark'
  await settle(4)
  const darkBg = getComputedStyle(find('.sb-shell')).backgroundColor
  check(darkBg === 'rgb(15, 22, 35)', 'dark mode background not applied: ' + darkBg)

  const dlg = find('#workSettings')
  dlg.style.width = '420px'
  await settle(8)
  const narrowShell = find('.sb-shell')
  check(narrowShell.scrollWidth <= narrowShell.clientWidth + 1, 'narrow overflow at 420px: ' + narrowShell.scrollWidth + ' > ' + narrowShell.clientWidth)
  const narrowCards = findAll('.sb-card')
  const nr0 = narrowCards[0].getBoundingClientRect(), nr1 = narrowCards[1].getBoundingClientRect()
  check(nr1.top >= nr0.bottom - 1, 'narrow layout should collapse to 1 column: ' + nr0.bottom + ' vs ' + nr1.top)
  dlg.style.width = ''
  delete document.documentElement.dataset.fish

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
  check(find('.sb-hero-title').textContent === 'Spellbook' && find('.sb-sandbox-title').textContent === 'Try desk',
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
        check(!findAll('.sb-inspector-actions button').some(b => ['Edit', 'Forget', '编辑', '遗忘'].includes(b.textContent.trim())),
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
  const reopenViaSpell = async (focusText) => {
    editor.focus()
    setInput(editor, '/spell ' + focusText)
    pressKey(editor, 'Enter')
    const listCall = await takeSpellCall('list')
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
  const bOpen1 = await reopenViaSpell('会话B关注点')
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
  const bOpen2 = await reopenViaSpell('会话B更新列表')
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
  const bOpen3 = await reopenViaSpell('会话B错误隔离')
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

  return true
})()
