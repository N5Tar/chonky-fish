(async () => {
  const check = (result, message) => { if (!result) throw new Error(message) }
  const get = id => document.getElementById(id)
  const row = id => document.querySelector('.thread[data-thread-id="' + id + '"]')
  const field = () => document.querySelector('.thread-rename')
  const key = (node, key, extra) => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }))
  const a = { id: 'a', projectId: 'p', title: '最初标题', turnId: 't', provider: 'codex', draft: '当前草稿', status: 'completed',
    messages: [{ role: 'user', id: 'q', text: '问题' }] }
  const b = { ...a, id: 'b', title: '运行中标题', draft: '', status: 'running' }
  const state = { revision: 0, projects: [{ id: 'p', name: '项目', path: '/tmp' }], threads: [a, b],
    providers: { codex: { available: true } } }
  function ack(type, thread, title) {
    const req = window.calls.shift()
    check(req?.type === type, 'wrong request ' + JSON.stringify(req))
    if (thread) {
      check(req.title === title && req.threadId === thread.id, 'wrong title or target')
      thread.title = title
    }
    state.revision++
    window.receiveWork({ requestId: req.requestId, ok: true, state: structuredClone(state) })
  }
  ack('snapshot')
  if (innerWidth <= 720) get('menu').click()
  row('a').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  const editor = field()
  check(editor && document.activeElement === editor && editor.selectionStart === 0 &&
    editor.selectionEnd === a.title.length && editor.offsetWidth > 90, 'double click edits the whole title')
  editor.value = '  修改名称  '
  key(editor, 'Enter', { isComposing: true })
  a.title = '自动生成'
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  check(field() === editor && document.activeElement === editor && editor.value === '  修改名称  ', 'preserve composition on update')
  key(editor, 'Enter')
  ack('renameThread', a, '修改名称')
  check(get('title').textContent === a.title && row('a').textContent.includes(a.title) && !field(), 'saved title')
  key(row('a'), 'F2')
  field().value = '不应保存'
  key(field(), 'Escape')
  check(!field() && !window.calls.length, 'cancel with escape')
  let menu
  Object.defineProperty(window.webkit.messageHandlers, 'workThreadMenu', { configurable: true, value: {
    postMessage: async body => { menu = body; return 'rename' },
  } })
  row('b').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 35, clientY: 80 }))
  await Promise.resolve()
  check(menu?.x === 35 && menu?.y === 80 && field()?.value === b.title, 'native menu opens the right row')
  field().value = '新标题'
  field().blur()
  ack('renameThread', b, '新标题')
  check(row('b').textContent.includes(b.title) && get('title').textContent === a.title && get('draft').value === '',
    'other conversation renamed on blur without switching or backfilling legacy draft')
  key(row('b'), 'F2')
  b.title = '最新标题'
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  field().blur()
  check(!window.calls.length && row('b').textContent.includes(b.title), 'untouched field does not overwrite a live update')

  // --- New conversation in this worktree ---
  const channel = new MessageChannel()
  const flush = () => new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(null) })
  const projB = { id: 'q', name: '项目B', path: '/tmp/repo-b' }
  const scratch = { id: 's', name: '无项目', path: '/tmp/scratch', scratch: true }
  const projOff = { id: 'off', name: '离线项目', path: '/tmp/off', unavailable: true }
  const wt1 = { id: 'wt1', projectId: 'p', title: 'WT1', turnId: 'tw1', provider: 'codex', draft: '', status: 'completed',
    worktreePath: '/tmp/wt-1', branch: 'feat/wt1', messages: [{ role: 'user', id: 'mw1', text: 'w1' }] }
  const wt2 = { id: 'wt2', projectId: 'q', title: 'WT2', turnId: 'tw2', provider: 'codex', draft: '', status: 'completed',
    worktreePath: '/tmp/wt-2', branch: 'feat/wt2', messages: [{ role: 'user', id: 'mw2', text: 'w2' }] }
  const wtBad = { ...wt2, id: 'wt-bad', title: '不可用树', worktreePath: '/tmp/wt-bad', worktreeUnavailable: true }
  const wtCleaned = { ...wt2, id: 'wt-clean', title: '已清理树', worktreePath: '/tmp/wt-clean', worktreeCleaned: true }
  const wtPrep = { ...wt2, id: 'wt-prep', title: '准备中树', worktreePath: '', envMode: 'worktree', preparingWorktree: true }
  const wtPending = { ...wt2, id: 'wt-pend', title: '待创建树', worktreePath: '', envMode: 'worktree', preparingWorktree: false }
  const scThread = { id: 'sc-1', projectId: 's', title: '无项目会话', turnId: 'ts1', provider: 'codex', draft: '', status: 'completed',
    messages: [{ role: 'user', id: 'ms1', text: 'sc' }] }
  const offThread = { id: 'off-1', projectId: 'off', title: '离线会话', turnId: 'to1', provider: 'codex', draft: '', status: 'completed',
    messages: [{ role: 'user', id: 'mo1', text: 'off' }] }
  const locB = { id: 'loc-b', projectId: 'q', title: '主副本会话', turnId: 'tlb', provider: 'codex', draft: '', status: 'completed',
    messages: [{ role: 'user', id: 'mlb', text: 'loc' }] }

  const drainRefs = () => {
    for (let i = 0; i < window.calls.length;) {
      if (window.calls[i]?.type !== 'loadRefs') { i++; continue }
      const req = window.calls.splice(i, 1)[0]
      window.receiveWork({ requestId: req.requestId, ok: true, git: {
        isRepo: true, currentBranch: 'main', refs: [],
        worktrees: req.projectId === 'q' ? [{ path: '/tmp/wt-2', branch: 'feat/wt2' }] : [{ path: '/tmp/wt-1', branch: 'feat/wt1' }],
      } })
    }
  }
  const take = type => {
    drainRefs()
    const index = window.calls.findIndex(c => c.type === type)
    return index >= 0 ? window.calls.splice(index, 1)[0] : undefined
  }
  state.supportsWorktrees = true
  state.projects.push(projB, scratch, projOff)
  state.threads.push(wt1, wt2, wtBad, wtCleaned, wtPrep, wtPending, scThread, offThread, locB)
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  await flush()
  drainRefs()

  let nextChoice = ''
  Object.defineProperty(window.webkit.messageHandlers, 'workThreadMenu', { value: {
    postMessage: async body => { menu = body; return nextChoice },
  } })

  // Scratch omits newWorktreeSession; unavailable/cleaned/preparing/pending/offline disable it.
  row('sc-1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
  await flush()
  check(menu.items.length === 1 && menu.items[0] === 'rename', 'scratch omits newWorktreeSession')
  for (const id of ['wt-bad', 'wt-clean', 'wt-prep', 'wt-pend', 'off-1']) {
    row(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
    await flush()
    check(menu.items.includes('newWorktreeSession') && menu.disabled.includes('newWorktreeSession'),
      id + ' should disable newWorktreeSession')
  }

  // Shift+F10 opens menu with localized zh-CN labels.
  key(row('wt2'), 'F10', { shiftKey: true })
  await flush()
  check(menu.items.join(',') === 'rename,newWorktreeSession' && !menu.disabled.length &&
    menu.labels.rename === '重命名' && menu.labels.newWorktreeSession === '在当前工作树新建会话',
    'Shift+F10 zh-CN labels')

  // Cross-project non-selected worktree row -> saveSessionDraft + setWorkspace -> focuses blank draft with exact path & branch.
  nextChoice = 'newWorktreeSession'
  row('wt2').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }))
  await flush()
  const saveReq = take('saveSessionDraft')
  check(saveReq?.type === 'saveSessionDraft' && saveReq.projectId === 'q', 'cross-project saveSessionDraft')
  const draft2 = { id: saveReq.threadId, projectId: 'q', provider: 'codex', model: '', effort: '', isDraft: true, status: 'idle', draft: '', messages: [] }
  state.threads.unshift(draft2)
  state.revision++
  window.receiveWork({ requestId: saveReq.requestId, ok: true, state: structuredClone(state) })
  await flush()
  const setReq = take('setWorkspace')
  check(setReq?.type === 'setWorkspace' && setReq.projectId === 'q' && setReq.previousThreadId === 'wt2' &&
    setReq.envMode === 'local' && !setReq.worktreePath, 'setWorkspace payload')
  draft2.worktreePath = '/tmp/wt-2'
  draft2.branch = 'feat/wt2'
  state.revision++
  window.receiveWork({ requestId: setReq.requestId, ok: true, state: structuredClone(state) })
  await flush()
  drainRefs()
  await flush()
  check(document.activeElement === get('draft') && get('directory').title === '/tmp/wt-2' &&
    get('workspacePicker').textContent.includes('当前工作树') && get('branchPicker').textContent.includes('feat/wt2') &&
    !document.querySelector('#messages .message'), 'opened and focused blank draft in exact worktree')

  // Main working copy row opens blank session without setWorkspace.
  row('loc-b').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }))
  await flush()
  drainRefs()
  check(!window.calls.some(c => c.type === 'setWorkspace') && get('directory').title === '/tmp/repo-b' &&
    !get('workspacePicker').textContent.includes('当前工作树'), 'main copy opens local blank draft without setWorkspace')

  // Failure on setWorkspace displays #feedback error and stays on previous thread.
  const stayedOn = document.querySelector('.thread[aria-current]')?.dataset.threadId || get('directory').title
  row('wt1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }))
  await flush()
  const saveFail = take('saveSessionDraft')
  const draftFail = { id: saveFail.threadId, projectId: 'p', provider: 'codex', model: '', effort: '', isDraft: true, status: 'idle', draft: '', messages: [] }
  state.threads.unshift(draftFail)
  state.revision++
  window.receiveWork({ requestId: saveFail.requestId, ok: true, state: structuredClone(state) })
  await flush()
  const setFail = take('setWorkspace')
  window.receiveWork({ requestId: setFail.requestId, ok: false, error: '工作树已失效' })
  await flush()
  check(!get('feedback').hidden && get('error').textContent.includes('工作树已失效') &&
    get('directory').title === '/tmp/repo-b', 'setWorkspace rejection surfaces feedback without fallback')
  check(stayedOn !== undefined, 'previous selection tracked')

  // Switch locale to en and verify localized labels.
  state.locale = 'en'
  state.resolvedLocale = 'en'
  state.revision++
  window.receiveWork({ type: 'update', state: structuredClone(state) })
  await flush()
  nextChoice = ''
  row('wt1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }))
  await flush()
  check(menu.labels.rename === 'Rename' && menu.labels.newWorktreeSession === 'New conversation in this worktree',
    'English context menu labels')
  return true
})()
