(async () => {
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const find = selector => document.querySelector(selector)
  const channel = new MessageChannel()
  const tick = () => new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(null) })
  const state = {
    revision: 1, locale: 'zh-CN', resolvedLocale: 'zh-CN', details: true, providerSettings: true, followUpMode: 'steer',
    projects: [{ id: 'p', name: '项目', path: '/tmp/memory-ui' }],
    providers: { codex: { driver: 'codex', enabled: true, available: true, name: 'Codex', models: [{ id: 'gpt-5' }] } },
    memoryStatus: { enabled: true, useMemories: true, running: false, count: 12, lastError: '', pendingCount: 7, historyCount: 3 },
    threads: [{ id: 'a', projectId: 'p', title: '记忆测试', provider: 'codex', status: 'completed', draft: '',
      messages: [
        { id: 'q', role: 'user', text: '请继续' },
        { id: 'answer', role: 'assistant', turnId: 'turn', completedAt: '2026-12-21T10:30:00Z', text: '已参考历史记忆。',
          memoryCitations: { entries: [{ path: 'MEMORY.md', startLine: 12, endLine: 14, note: '会话结构与审查约定' }], threadIds: ['11111111-1111-4111-8111-111111111111'] } },
      ] }],
  }
  const seen = []
  function reply(msg, extra = {}) {
    window.receiveWork({ requestId: msg.requestId, ok: true, state: structuredClone(state), ...extra })
  }
  function answerOthers() {
    for (const msg of [...window.calls]) {
      if (msg.type === 'memories') continue
      const index = window.calls.indexOf(msg)
      if (index >= 0) window.calls.splice(index, 1)
      seen.push(msg)
      if (msg.type === 'snapshot') reply(msg)
      else if (msg.type === 'loadRefs') window.receiveWork({ requestId: msg.requestId, ok: true, git: { isRepo: false, refs: [], worktrees: [] } })
      else if (msg.type === 'threadDetails') {
        const data = msg.input.action === 'shortcuts' ? { scripts: [] }
          : msg.input.action === 'info' ? { cwd: '/tmp/memory-ui', scripts: [] }
          : { jobs: [], servers: [] }
        window.receiveWork({ requestId: msg.requestId, ok: true, data })
      } else if (msg.type === 'providerSettings') {
        reply(msg, { data: { generators: [], selections: {}, cleanup: false } })
      } else if (msg.type === 'setLocale') {
        state.locale = msg.locale
        state.resolvedLocale = msg.locale === 'en' ? 'en' : 'zh-CN'
        state.revision++
        reply(msg)
      }
    }
  }
  async function settle() {
    for (let i = 0; i < 14; i++) { answerOthers(); await tick() }
  }
  async function respondMemory(action, change) {
    await settle()
    const index = window.calls.findIndex(msg => msg.type === 'memories' && msg.input.action === action)
    check(index >= 0, 'missing memories ' + action + ' request: ' + JSON.stringify(window.calls))
    const msg = window.calls.splice(index, 1)[0]
    seen.push(msg)
    if (action === 'setSettings') state.memoryStatus.useMemories = msg.input.useMemories
    if (change) change(msg)
    const data = structuredClone(state.memoryStatus)
    state.revision++
    reply(msg, { data })
    await settle()
  }
  async function click(selector) {
    const node = find(selector)
    check(node, 'missing ' + selector)
    node.click()
    await settle()
  }
  async function updateMemory(change) {
    Object.assign(state.memoryStatus, change)
    state.revision++
    window.receiveWork({ type: 'update', state: structuredClone(state) })
    await settle()
  }
  const initial = window.calls.shift()
  check(initial?.type === 'snapshot', 'missing initial snapshot')
  reply(initial)
  await settle()
  check(Array.isArray(window.detailCalls), 'details bridge missing')
  check(!find('.memory-citations-toggle'), 'retired citation UI is still visible')
  await click('#settings')
  await click('[data-setting=memories]')
  check(find('#workSettings').open && !find('[data-panel=memories]').hidden, 'memory settings missing')
  check(find('.memory-plugin-state strong')?.textContent === '已启用' &&
    find('.memory-plugin-state')?.textContent.includes('12'), 'status missing')
  check(document.querySelectorAll('.memory-toggle').length === 1 && !find('.memory-model-selector'), 'retired settings found')
  const history = '.memory-actions .is-secondary'
  check(find('.memory-plugin-state').textContent.includes('7 条消息待整理') &&
    find(history)?.textContent.includes('3'), 'missing pending or history counts')
  check(!window.calls.some(m => m.type === 'memories'), 'settings must not preload memory text')
  await click('.memory-view')
  async function listChunk(offset, items, nextOffset) {
    const i = window.calls.findIndex(m => m.type === 'memories' && m.input.action === 'list')
    check(i >= 0, 'missing list request')
    const [msg] = window.calls.splice(i, 1)
    check(msg.input.offset === offset, 'wrong list offset')
    window.receiveWork({ requestId: msg.requestId, ok: true, data: { items, nextOffset } })
    await settle()
  }
  const user = { projectId: 'p', project: '项目', threadId: 'a', thread: '设置', topic: '偏好',
    sourceRole: 'user', body: '保留 <b>原文</b>', action: '指定' }
  await listChunk(undefined, [{ ...user, id: 'one' }], 1)
  await listChunk(1, [{ ...user, id: 'two', sourceRole: 'assistant', body: '采用蓝色', confirmation: '可以' },
    ...Array.from({ length: 10 }, (_, i) => ({ ...user, id: String(i), sourceRole: 'assistant', kind: 'result' }))], null)
  check(document.querySelectorAll('.memory-entry').length === 12 && find('.memory-entry p').textContent === user.body &&
    !find('.memory-list-note'), 'expected both chunks with literal text and no mismatch warning')
  await click('.memory-sources [data-source=confirmed]')
  check(document.querySelectorAll('.memory-entry').length === 1 && find('.memory-entry blockquote')?.textContent.includes('可以'),
    'user confirmation missing from filtered results')
  check(!window.calls.some(m => m.type === 'memories'), 'filtering reloaded from disk')
  await updateMemory({ count: 13 })
  check(document.querySelectorAll('.memory-entry').length === 1 && !find('.memory-list-note'),
    'count addition while viewing must not show a mismatch warning')
  await click('.memory-toolbar .cf-btn')
  await listChunk(undefined, [], null)
  check(find('.memory-list-message')?.textContent === '还没有保存的记忆' && !find('.memory-list-note'),
    'refresh empty state missing')
  await click('.memory-toolbar .cf-btn')
  const failIndex = window.calls.findIndex(m => m.type === 'memories' && m.input.action === 'list')
  check(failIndex >= 0, 'missing list refresh request')
  const [failMsg] = window.calls.splice(failIndex, 1)
  window.receiveWork({ requestId: failMsg.requestId, ok: false, error: '读取失败' })
  await settle()
  check(find('.memory-list-message')?.textContent === '读取记忆失败，请刷新重试。' && !find('.memory-list-note'),
    'refresh error state missing')
  await click('.memory-toolbar .cf-btn')
  await listChunk(undefined, [{ ...user, id: 'fresh' }], null)
  check(document.querySelectorAll('.memory-entry').length === 1 && !find('.memory-list-note'),
    'list must render loaded items regardless of status.count')
  await click('.memory-toolbar .tool-icon')
  check(!find('.memory-entry'), 'retained records on return')
  await click('.memory-toggle input')
  await respondMemory('setSettings')
  check(!state.memoryStatus.useMemories && !find('.memory-toggle input').checked && find(history).disabled &&
    find('.memory-view').disabled, 'pause failed')
  await click('.memory-toggle input')
  await respondMemory('setSettings')
  check(state.memoryStatus.useMemories && find('.memory-toggle input').checked, 'enable failed')
  await updateMemory({ count: 14, enabled: false })
  check(find(history).disabled, 'history import enabled with plugin off')
  await updateMemory({ enabled: true })
  check(find('.memory-plugin-state').textContent.includes('14'), 'no live count update')
  await click(history)
  const help = find('#memoryHistoryHelp')?.textContent
  check(['所有项目', '3', '逐个', '你的消息', '最终回复', '记忆整理模型', '暂停记忆'].every(text => help?.includes(text)),
    'history confirmation must describe scope and risks')
  await click('.memory-history-confirm .is-ghost')
  check(find(history), 'history cancellation failed')
  await click(history)
  await updateMemory({ historyCount: 2 })
  check(!find('#memoryHistoryHelp'), 'stale confirmation after a scope change')
  await click(history)
  check(!window.calls.some(m => m.type === 'memories'), 'unexpected memory IPC')
  await click('.memory-history-confirm .is-primary')
  await respondMemory('importHistory', msg => {
    check(Object.keys(msg.input).length === 1, 'history request must only include the action')
    state.memoryStatus.historyCount = 0
  })
  check(!find(history) && !window.calls.some(m => m.type === 'memories'), 'repeated history import')
  for (const [failureReason, text] of [['model', '模型未能'], ['storage', '未能保存'], ['private-text', '未能完成']]) {
    await updateMemory({ lastError: 'extraction', failureReason })
    const error = find('.memory-error')?.textContent
    check(error?.includes(text) && error.includes('重试') && !error.includes('private-text'), 'unsafe or missing error')
  }
  await updateMemory({ lastError: '', failureReason: '', pendingCount: 0 })
  check(!find('.memory-error') && !find('.memory-plugin-state').textContent.includes('待整理'), 'stale memory status')
  await click('.memory-actions button')
  await respondMemory('reset', () => { state.memoryStatus.count = 0 })
  check(find('.memory-actions button').disabled, 'reset did not disable on an empty store')
  const language = document.getElementById('settingsLanguage')
  language.value = 'en'
  language.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  check(seen.some(msg => msg.type === 'setLocale' && msg.locale === 'en'), 'language switch did not reach host')
  check(find('[data-setting="memories"]')?.textContent.trim() === 'Memories' &&
    find('.memory-settings > h2')?.textContent === 'Workbench memories' &&
    find('.memory-toggle')?.textContent.includes('Use memories') &&
    find('.memory-plugin-state')?.textContent.includes('Saved memories'), 'memory UI did not switch to English: ' +
      [document.documentElement.lang, find('[data-setting="memories"]')?.textContent, find('.memory-settings > h2')?.textContent,
        find('.memory-toggle')?.textContent].join(' / '))

  // Per-thread memory toggle is removed; the rest of the details panel remains usable.
  find('#closeSettings').click()
  await settle()
  if (!find('.dt-card')) await click('#toggleDetails')
  check(!!find('.dt-card'), 'details panel missing')
  check(!find('.dt-memory-section') && !find('.dt-memory-toggle') && !find('.dt-memory-toggle input'),
    'per-thread memory UI must be removed')
  check(!find('.dt-card').textContent.includes('参与记忆读写') &&
    !find('.dt-card').textContent.includes('Include in memory read and write'),
    'per-thread memory copy must be removed')
  check(!window.calls.some(msg => msg.type === 'setThreadMemoryMode') &&
    !seen.some(msg => msg.type === 'setThreadMemoryMode'),
    'retired setThreadMemoryMode IPC must not be sent')
  return true

})()
