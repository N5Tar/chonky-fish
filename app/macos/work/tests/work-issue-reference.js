(async () => {
  const get = id => document.getElementById(id)
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const channel = new MessageChannel()
  async function settle() {
    for (let i = 0; i < 8; i++) await new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(null) })
  }
  const editor = get('draft'), menu = get('composerMenu'), send = get('send')
  const chip = document.querySelector('.issue-reference')
  const cancel = () => chip.querySelector('.tool-icon').click()
  const key = key => editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  function input(text) {
    editor.value = text
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const handlers = window.webkit.messageHandlers
  Object.defineProperty(handlers, 'workFiles', { value: {} })
  const row = { id: 24, title: '搜索提速', count: 2, threadIds: [] }
  const issues = [row, { id: 12, title: '其他目标', count: 0, threadIds: [] }]
  const thread = { id: 'a', projectId: 'p', provider: 'codex', title: '测试方案', messages: [], draft: '', status: 'idle' }
  const source = { ...thread, id: 'source', projectId: 'q', title: '原始评测', worktreePath: '/source/tree' }
  const state = { revision: 1, projects: [{ id: 'p', name: '工作项目', path: '/tmp' }, { id: 'q', name: '来源项目', path: '/source' }],
    providers: { codex: { available: true } }, threads: [thread, source], issues }
  function reply(type) {
    const request = calls.shift()
    check(request?.type === type, 'expected ' + type + ', got ' + JSON.stringify(request))
    if (type === 'saveDraft') thread.draft = request.draft
    state.revision++
    window.receiveWork({ requestId: request.requestId, ok: true, state: structuredClone(state) })
    return request
  }
  function available(value) {
    state.issues = value
    state.revision++
    window.receiveWork({ type: 'update', state: structuredClone(state) })
  }
  reply('snapshot')
  check(get('attach').hidden && editor.placeholder.includes('# 引用议题'), 'independent of attachments')
  input('## 标题')
  check(menu.hidden, 'Markdown heading')
  input('普通文本 #24')
  check(!menu.hidden && menu.children.length === 1 && chip.hidden, 'number lookup does not attach')
  const beforeOrdinary = thread.draft
  key('Enter')
  const ordinary = reply('startTurn')
  check(ordinary.draft === '普通文本 #24' && ordinary.expectedDraft === beforeOrdinary && !calls.length, 'sent literal number')

  input('方案 #搜')
  check(!menu.hidden && menu.children.length === 1 && menu.textContent.includes('#24 搜索提速'), 'title lookup')
  key('Tab')
  check(chip.textContent.includes('#24 搜索提速') && !chip.hidden && editor.value === '方案 ', 'explicit reference')
  input('方案 B')
  check(!calls.length && !send.disabled, 'no implicit read or binding')
  chip.querySelector('.truncate').click()
  const read = calls.shift()
  check(read?.type === 'issues' && read.input.action === 'read' && read.input.issueId === 24, 'on-demand preview')
  window.receiveWork({ requestId: read.requestId, ok: true, data: {
    ...row, notes: [{ id: 1, kind: 'answer', text: '只预览 **共享内容** [报告](report.md#L3)\n\n<script>window.leaked = true</script>',
      threadId: source.id, hasVisuals: true },
    { id: 2, kind: 'answer', text: '[报告](report.md#L3)', threadId: null }],
  } })
  await settle()
  const chart = calls.shift()
  check(chart?.input.action === 'visuals' && chart.input.issueId === 24 && chart.input.noteId === 1 &&
    !chart.threadId, 'reference preview loaded the wrong chart')
  window.receiveWork({ requestId: chart.requestId, ok: true, data: {
    visuals: { before: [], after: ['<html><head><title>性能看板</title></head><body>展示</body></html>'] },
  } })
  await settle()
  const dialog = document.querySelector('.issue-reference-preview')
  check(dialog.querySelector('.chat-markdown').getBoundingClientRect().left ===
    dialog.querySelector('.issue-reference-content').getBoundingClientRect().left, 'reference content should have no extra inset')
  const [original, deleted] = dialog.querySelectorAll('.issue-note')
  check(original.querySelector('.message > .body.chat-markdown a[href="file:///source/tree/report.md"][data-line="3"]') &&
    deleted.textContent.includes('报告') && !deleted.querySelector('a[href^="file:"]'),
    'reference links must resolve against the source worktree, never the composing thread')
  check(dialog.open && dialog.querySelector('.chat-markdown strong')?.textContent === '共享内容' &&
    dialog.querySelector('.visual-frame iframe')?.title === '性能看板' && dialog.textContent.includes('来源项目') &&
    !dialog.querySelector('script') && !window.leaked, 'safe Markdown, chart and origin in reference preview')
  dialog.close()
  check(await window.flushWorkDrafts() === true && !calls.length, 'flush must not save composer draft')
  available([])
  key('Enter')
  check(!calls.length && send.disabled && !chip.hidden && chip.textContent.includes('已删除'), 'deleted issue blocks send')
  available(undefined)
  check(!chip.hidden && chip.textContent.includes('已停用') && send.disabled, 'unavailable plugin preserves tag')
  cancel()
  check(chip.hidden && !send.disabled && editor.value === '方案 B', 'remove without plugin')
  input('方案 B #24')
  check(menu.hidden, 'no issue menu when disabled')
  available(issues)
  input('方案 B #12')
  menu.firstElementChild.click()
  check(!chip.hidden && send.disabled && chip.textContent.includes('暂无共享内容'), 'empty issue')
  input('方案 B #24')
  key('ArrowDown')
  key('Enter')
  check(!chip.hidden && chip.textContent.includes('搜索提速') && !send.disabled && !calls.length, 'replace and choose by keyboard')
  const beforeIssue = thread.draft
  send.click()
  const pending = calls[0]
  check(pending?.type === 'startTurn' && pending.expectedDraft === beforeIssue && calls.length === 1, 'direct issue send')
  const sent = pending.draft
  check(sent.includes('方案 B') && sent.includes('"issue":{"id":24,"title":"搜索提速"}') &&
    !sent.includes('只预览') && !sent.includes('性能看板'), 'metadata-only sent issue draft')
  thread.draft = ''
  thread.messages = [{ role: 'user', id: 'sent', text: sent }]
  check(reply('startTurn').draft === sent && !calls.length, 'no write to issue')
  check(chip.hidden && get('messages').querySelector('.sent-issue')?.textContent === '#24 搜索提速' &&
    !get('messages').textContent.includes('fish-files'), 'sent tag and reset')

  // Restoring an existing rich draft and removing only its issue must not
  // change an inline citation, the reply target or the user's text.
  const citation = { version: 1, messageId: 'answer', threadId: 'a', text: '原文', prefix: '', suffix: '', start: 0, end: 2 }
  const metadata = { files: [], citations: [{ offset: 0, citation }], issue: { id: 24, title: row.title },
    replyTo: { messageId: 'answer', text: '原文', agents: [] } }
  thread.draft = '\uFFFC 追问\x1efish-files:' + JSON.stringify(metadata)
  thread.messages.push({ id: 'answer', role: 'assistant', text: citation.text })
  thread.followUps = [{ id: 'waiting', text: thread.draft, state: 'queued', savedDraft: '' }]
  available(issues)
  check(!chip.hidden && chip.textContent.includes('#24 搜索提速') && !calls.length, 'queued draft restores only the reference')
  available(undefined)
  cancel()
  check(await window.flushWorkDrafts() === true && !calls.length && !get('replyBanner').hidden &&
    get('citedDraft').textContent.includes('原文') && chip.hidden, 'keep reply and citation after removal')

  // English mode i18n for composer # menu, reference chip/preview, and malformed/mismatched read responses.
  state.locale = 'en'
  state.resolvedLocale = 'en'
  available(issues)
  input('Keep user text #24')
  check(!menu.hidden && menu.textContent.includes('2 shared items · Tab to cite') &&
    menu.textContent.includes('24 搜索提速'), 'composer # menu did not switch to English while preserving title')
  key('Tab')
  check(!chip.hidden && editor.value === 'Keep user text ' &&
    chip.querySelector('.truncate')?.textContent === '#24 搜索提速' &&
    chip.querySelector('.truncate')?.title === 'Preview #24 搜索提速' &&
    chip.querySelector('.tool-icon')?.getAttribute('aria-label') === 'Remove issue reference',
  'reference chip did not switch to English')
  // Malformed response must show error, never crash or render empty state.
  chip.querySelector('.truncate').click()
  let refRead = calls.shift()
  window.receiveWork({ requestId: refRead.requestId, ok: true, data: { id: 24, notes: [{ nope: 1 }] } })
  await settle()
  let refDialog = document.querySelector('.issue-reference-preview')
  check(refDialog?.open && refDialog.getAttribute('aria-label') === 'Issue reference preview' &&
    refDialog.querySelector('header button')?.textContent === 'Close' &&
    refDialog.querySelector('.issue-reference-content')?.textContent === 'Could not load issue.',
  'malformed reference read did not render localized error')
  refDialog.close()
  // Mismatched issue ID must be ignored without showing wrong issue content.
  chip.querySelector('.truncate').click()
  refRead = calls.shift()
  window.receiveWork({ requestId: refRead.requestId, ok: true, data: { id: 999, notes: [{ id: 1, text: 'WRONG_ISSUE_TEXT' }] } })
  await settle()
  refDialog = document.querySelector('.issue-reference-preview')
  check(refDialog?.open && !refDialog.textContent.includes('WRONG_ISSUE_TEXT') &&
    refDialog.querySelector('.issue-reference-content')?.textContent === 'Loading…',
  'mismatched issue read leaked wrong content')
  refDialog.close()
  // Disabled / deleted / empty states in English.
  available([])
  check(chip.textContent.includes('Issue deleted'), 'deleted chip not localized in English')
  available(undefined)
  check(chip.textContent.includes('Issues plugin disabled'), 'disabled chip not localized in English')
  cancel()
  return true
})()
