import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDictation } from '../dictation.ts'
import { breakSentences, segmentPrefix } from '../algorithms/dictation.ts'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'

globalThis.__WORK_COMPOSER__ = DESKTOP.work.composer
globalThis.matchMedia = () => ({ matches: false })

function setup({ cleanup, rich = false, value = '前原文后', selection = { start: 1, end: 3 }, maxLength = 40000, comment = false, onReplace } = {}) {
  globalThis.window = new EventTarget()
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    getElementById: () => ({ getContext: () => null }), createElement: () => ({}), querySelector: () => null,
  })
  const makeEditor = initial => ({
    value: initial, maxLength, readOnly: false, scrollTop: 0, scrollHeight: 120,
    selectionStart: selection.start, selectionEnd: selection.end,
    setRangeText(text, a, b) {
      this.value = this.value.slice(0, a) + text + this.value.slice(b)
      this.selectionStart = this.selectionEnd = a + text.length
    },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
    dispatchEvent(event) { events.push(event.type) },
    focus() {},
  })
  const editor = makeEditor(comment ? '主草稿' : value)
  const target = comment ? makeEditor(value) : editor
  const button = { dataset: {}, setAttribute() {}, replaceChildren() {}, querySelector: () => null }
  const messages = [], changes = [], edits = [], submits = [], previews = [], previewOps = [], notices = [], events = [], cleanupTexts = [], finished = []
  let threadId = 'a'
  let previewActive = false
  const workspace = {
    view: () => ({ thread: { id: threadId }, state: { textGeneration: { cleanup: Boolean(cleanup) } } }),
    providers: cleanup && (async input => {
      cleanupTexts.push(input.text)
      return cleanup(input)
    }),
  }
  const controller = createDictation({ async postMessage(message) { messages.push(message) } }, {
    editor, button, workspace, submit: () => submits.push(editor.value),
    refresh() {}, notice: text => notices.push(text),
    draftEditor: () => ({
      selection: () => selection, focus() {},
      preview(text, start, end) {
        if (!rich) return false
        previewActive = text !== null
        previews.push(text)
        previewOps.push({ text, start, end })
        return true
      },
      replace(text, start, end) {
        if (rich && previewActive) return false
        if (onReplace && onReplace(text, start, end) === false) return false
        changes.push(text)
        edits.push({ text, start, end })
        editor.setRangeText(text, start, end)
        return true
      },
    }),
  })
  if (comment) controller.start(target, button, text => notices.push(text))
  else button.onclick()
  const id = messages[0].id
  const emit = (phase, text) => window.workSpeechEvent({ id, phase, text })
  return {
    controller, editor, target, button, messages, changes, edits, submits, emit,
    previews, previewOps, notices, events, cleanupTexts, finished,
    setThread(next) { threadId = next },
  }
}

test('partial revisions are visible in the selection, survive a render and commit once on stop', async () => {
  const x = setup()
  await x.emit('recording')
  for (let i = 1; i <= 150; i++) {
    const text = '长句'.repeat(i) + (i % 2 ? '甲' : '乙')
    await x.emit('partial', text)
    assert.equal(x.editor.value, '前' + text + '后')
    assert.equal(x.controller.displayText('前原文后'), x.editor.value)
    assert.equal(x.changes.length, 0)
  }
  x.button.onclick()
  assert.equal(x.messages.at(-1).action, 'stop')
  assert.equal(x.editor.value, '前' + '长句'.repeat(150) + '乙后')
  await x.emit('partial', '完整内容')
  await x.emit('final', '完整内容。')
  await x.emit('final', '迟到结果')
  assert.equal(x.editor.value, '前完整内容。后')
  assert.deepEqual(x.changes, ['完整内容。'])
  assert.deepEqual(x.submits, [])
  assert.equal(x.editor.readOnly, false)
})

test('empty, failed, abruptly truncated or cancelled stop retains partial text without sending', async () => {
  for (const [phase, text] of [['final', ''], ['error', '超时'], ['cancelled'], ['final', '结尾'], ['final', '前文']]) {
    const x = setup()
    await x.emit('recording')
    await x.emit('partial', '前文和结尾')
    x.controller.stop(true)
    await x.emit(phase, text)
    assert.equal(x.editor.value, '前前文和结尾后')
    assert.deepEqual(x.submits, [])
    assert.equal(x.editor.readOnly, false)
  }
})

test('explicit cancel restores selection content and stale callbacks cannot touch a new draft', async () => {
  const x = setup()
  await x.emit('recording')
  await x.emit('partial', '临时内容')
  x.controller.cancel()
  assert.equal(x.editor.value, '前原文后')
  await x.emit('final', '迟到')
  assert.deepEqual(x.changes, [])
  x.button.onclick()
  const id = x.messages.at(-1).id
  await window.workSpeechEvent({ id, phase: 'recording' })
  await window.workSpeechEvent({ id, phase: 'partial', text: '新预览' })
  x.editor.value = '其他草稿'
  await window.workSpeechEvent({ id, phase: 'final', text: '旧结果' })
  assert.equal(x.editor.value, '其他草稿')
})

test('rich editor previews are reversible and cleanup cannot replace a long sentence with only the tail', async () => {
  const x = setup({ rich: true, cleanup: async () => ({ text: '末尾' }) })
  await x.emit('recording')
  await x.emit('partial', '开头')
  assert.deepEqual(x.previews, ['开头'])
  x.controller.stop(true)
  await x.emit('final', '开头中间末尾')
  assert.deepEqual(x.previews, ['开头', '开头中间末尾', null])
  assert.deepEqual(x.submits, ['前开头中间末尾后'])
})

test('a missing stop reply ends recording and preserves the editable draft', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = setup()
  await x.emit('recording')
  await x.emit('partial', '保留这段')
  x.controller.stop(true)
  t.mock.timers.tick((DESKTOP.work.composer.finalTimeoutSeconds + 1) * 1000)
  assert.equal(x.editor.value, '前保留这段后')
  assert.equal(x.editor.readOnly, false)
  assert.equal(x.messages.at(-1).action, 'cancel')
  assert.deepEqual(x.submits, [])
})

test('continuous dictation crosses minute boundaries and hiding preserves the draft without submitting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const ending of ['visibilitychange', 'cancelled', 'pagehide']) {
    const x = setup()
    await x.emit('recording')
    let full = ''
    for (let minute = 0; minute < 90; minute++) {
      t.mock.timers.tick(60_000)
      full += '第' + minute + '段' + '长语音'.repeat(90)
      await x.emit('partial', full)
      assert.equal(x.editor.value, '前' + full + '后')
      assert.equal(x.messages.length, 1)
    }
    if (ending === 'cancelled') await x.emit('cancelled')
    else if (ending === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    else {
      document.hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
    }
    assert.deepEqual(x.changes, [full])
    assert.deepEqual(x.submits, [])
    assert.equal(x.editor.readOnly, false)
    await x.emit('final', '迟到')
    assert.equal(x.editor.value, '前' + full + '后')
  }
})

test('overflow keeps the entire transcript locally and never submits a prefix', async () => {
  for (const phase of ['final', 'error']) {
    const x = setup()
    let sheet
    document.body = { append(el) { sheet = el } }
    document.createElement = () => ({
      setAttribute() {}, append(...children) { this.children = children },
      showModal() { this.open = true }, select() { this.selected = true },
    })
    await x.emit('recording')
    const full = '开头' + '文字'.repeat(24000) + '结尾'
    await x.emit('partial', full)
    assert.equal(x.editor.value, '前' + full + '后')
    x.controller.stop(true)
    await x.emit(phase, phase === 'final' ? full : '失败')
    assert.equal(sheet.open, true)
    assert.equal(sheet.children[1].value, full)
    assert.equal(x.editor.value, '前原文后')
    assert.deepEqual(x.submits, [])
    assert.deepEqual(x.changes, [])
  }
})

test('manual stop preserves the visible draft quietly, but interrupted send needs explicit review', async () => {
  for (const rich of [false, true]) {
    for (const [phase, text] of [['final', ''], ['cancelled'], ['final', '前半句'], ['final', '后半句']]) {
      for (const send of [false, true]) {
        const x = setup({ rich })
        await x.emit('recording')
        await x.emit('partial', '前半句后半句')
        if (send) x.controller.stop(true)
        else x.button.onclick()
        await x.emit('transcribing')
        await x.emit(phase, text)
        assert.equal(x.editor.value, '前前半句后半句后')
        assert.equal(x.changes.length, 1)
        assert.deepEqual(x.submits, [])
        if (send) assert.match(x.notices.at(-1), /未发送/)
        else assert.equal(x.notices.at(-1), '')
      }
    }
  }
})

test('multi-segment dictation commits each segment in place and only writes the current segment range', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = setup({ value: '前缀[选中]后缀', selection: { start: 2, end: 6 } })
  await x.emit('segment', '忽略准备期')
  assert.equal(x.editor.value, '前缀[选中]后缀')
  await x.emit('recording')
  const first = '第一段。' + '长文内容'.repeat(200)
  await x.emit('partial', '第一段草稿')
  assert.equal(x.editor.value, '前缀第一段草稿后缀')
  await x.emit('segment', first)
  assert.equal(x.editor.value, '前缀' + first + '后缀')
  assert.equal(x.controller.displayText('前缀' + first + '后缀'), x.editor.value)
  assert.deepEqual(x.edits, [{ text: first, start: 2, end: 7 }])
  assert.match(x.notices.at(-1), /正在听写/)

  t.mock.timers.tick(90_000)
  const second = '第二段。'
  await x.emit('partial', '第二段预览')
  assert.equal(x.editor.value, '前缀' + first + '第二段预览后缀')
  assert.equal(x.controller.displayText('前缀' + first + '后缀'), x.editor.value)
  await x.emit('segment', second)
  assert.equal(x.editor.value, '前缀' + first + second + '后缀')
  assert.deepEqual(x.edits, [
    { text: first, start: 2, end: 7 },
    { text: second, start: 2 + first.length, end: 2 + first.length + '第二段预览'.length },
  ])

  await x.emit('partial', '第三段预览')
  await x.emit('segment', '')
  assert.equal(x.editor.value, '前缀' + first + second + '第三段预览后缀')
  assert.deepEqual(x.edits.at(-1), {
    text: '第三段预览',
    start: 2 + first.length + second.length,
    end: 2 + first.length + second.length + '第三段预览'.length,
  })

  const tail = '末段。'
  x.button.onclick()
  await x.emit('transcribing')
  await x.emit('partial', '末段')
  await x.emit('final', tail)
  await x.emit('segment', '迟到分段')
  await x.emit('final', '迟到末段')
  const formatted = '第一段。\n' + '长文内容'.repeat(200) + '第二段。\n第三段预览末段。'
  assert.equal(x.editor.value, '前缀' + formatted + '后缀')
  assert.deepEqual(x.edits.at(-1), {
    text: formatted,
    start: 2,
    end: 2 + first.length + second.length + '第三段预览'.length,
  })
  assert.equal(x.editor.selectionStart, 2 + formatted.length)
  assert.equal(x.editor.selectionEnd, 2 + formatted.length)
  assert.deepEqual(x.changes, [first, second, '第三段预览', formatted])
  assert.deepEqual(x.submits, [])
  assert.equal(x.editor.readOnly, false)
})

test('empty tail final submits after confirmed segments, while unconfirmed partial or error retains text', async () => {
  // Normal empty tail after confirmed segment(s) with no active partial
  const ok = setup()
  await ok.emit('recording')
  await ok.emit('segment', '')
  await ok.emit('segment', '已确认段。')
  ok.controller.stop(true)
  await ok.emit('final', '')
  assert.equal(ok.editor.value, '前已确认段。后')
  assert.deepEqual(ok.submits, ['前已确认段。后'])
  assert.equal(ok.editor.readOnly, false)

  // Empty segment with no preview must not mark the take as having a confirmed segment
  const empty = setup()
  await empty.emit('recording')
  await empty.emit('segment', '')
  empty.controller.stop(true)
  await empty.emit('final', '')
  assert.equal(empty.editor.value, '前原文后')
  assert.deepEqual(empty.submits, [])

  // Unconfirmed partial + empty final, error, or cancelled after segment keeps text without sending
  for (const [phase, text, hasPartial] of [
    ['final', '', true],
    ['error', '识别中断', true],
    ['error', '识别中断', false],
    ['cancelled', '', true],
    ['cancelled', '', false],
  ]) {
    const x = setup()
    await x.emit('recording')
    await x.emit('segment', '前段。')
    if (hasPartial) await x.emit('partial', '未确认后段')
    x.controller.stop(true)
    await x.emit(phase, text)
    const expectedBody = phase === 'final' && hasPartial
      ? '前段。\n未确认后段'
      : '前段。' + (hasPartial ? '未确认后段' : '')
    assert.equal(x.editor.value, '前' + expectedBody + '后')
    assert.deepEqual(x.submits, [])
    assert.match(x.notices.at(-1), /未发送/)
    assert.equal(x.editor.readOnly, false)
  }

  // Segment arriving during transcribing followed by empty final submits once
  const drain = setup()
  await drain.emit('recording')
  drain.controller.stop(true)
  await drain.emit('transcribing')
  await drain.emit('segment', '收尾段。')
  await drain.emit('final', '')
  assert.equal(drain.editor.value, '前收尾段。后')
  assert.deepEqual(drain.submits, ['前收尾段。后'])
})

test('English segments get a single space and Chinese/mixed boundaries never add stray spaces', async () => {
  const en = setup({ value: '', selection: { start: 0, end: 0 } })
  await en.emit('recording')
  await en.emit('segment', 'Hello.')
  await en.emit('partial', 'world')
  assert.equal(en.editor.value, 'Hello. world')
  en.controller.stop(true)
  await en.emit('final', 'world')
  assert.equal(en.editor.value, 'Hello. world')
  assert.deepEqual(en.submits, ['Hello. world'])

  const enTrunc = setup({ value: '', selection: { start: 0, end: 0 } })
  await enTrunc.emit('recording')
  await enTrunc.emit('segment', 'Hello.')
  await enTrunc.emit('partial', 'world wide')
  enTrunc.controller.stop(true)
  await enTrunc.emit('final', 'wide')
  assert.equal(enTrunc.editor.value, 'Hello. world wide')
  assert.deepEqual(enTrunc.submits, [])
  assert.match(enTrunc.notices.at(-1), /未发送/)

  const enNoDouble = setup({ value: '', selection: { start: 0, end: 0 } })
  await enNoDouble.emit('recording')
  await enNoDouble.emit('segment', 'first ')
  await enNoDouble.emit('segment', 'second')
  await enNoDouble.emit('segment', ' third')
  await enNoDouble.emit('segment', '!')
  await enNoDouble.emit('final', '')
  assert.equal(enNoDouble.editor.value, 'first second third!')

  const mixed = setup({ value: '', selection: { start: 0, end: 0 } })
  await mixed.emit('recording')
  await mixed.emit('segment', '打开')
  await mixed.emit('segment', 'Safari')
  await mixed.emit('segment', '查看')
  await mixed.emit('segment', '页面。')
  await mixed.emit('final', '')
  assert.equal(mixed.editor.value, '打开Safari查看页面。')
})

test('rich editor clears preview before each segment commit, cleans only final segment, and handles comment boxes', async () => {
  const rich = setup({
    rich: true,
    value: '前 \uFFFC 后',
    selection: { start: 4, end: 4 },
    cleanup: async ({ text }) => ({ text: text.replace(/^呃/, '') + '。' }),
  })
  await rich.emit('recording')
  await rich.emit('partial', '第一')
  await rich.emit('segment', '第一段。')
  await rich.emit('partial', '呃第二')
  rich.controller.stop(true)
  await rich.emit('final', '呃第二段')
  assert.deepEqual(rich.previewOps, [
    { text: '第一', start: 4, end: 4 },
    { text: null, start: 4, end: 4 },
    { text: '呃第二', start: 8, end: 8 },
    { text: '呃第二段', start: 8, end: 8 },
    { text: null, start: 8, end: 8 },
  ])
  assert.deepEqual(rich.edits, [
    { text: '第一段。', start: 4, end: 4 },
    { text: '第一段。\n第二段。', start: 4, end: 8 },
  ])
  assert.deepEqual(rich.cleanupTexts, ['呃第二段'])
  assert.deepEqual(rich.submits, ['前 \uFFFC 第一段。\n第二段。后'])
  assert.equal(rich.editor.readOnly, false)

  // Comment box multi-segment with empty tail final calls finish once
  const comment = setup({ comment: true, value: '批注前批注后', selection: { start: 3, end: 3 } })
  assert.equal(comment.controller.finish(() => comment.finished.push(comment.target.value)), true)
  await comment.emit('recording')
  await comment.emit('segment', '一段')
  await comment.emit('partial', '二')
  await comment.emit('segment', '')
  assert.equal(comment.target.value, '批注前一段二批注后')
  assert.equal(comment.events.filter(e => e === 'input').length, 2)
  assert.deepEqual(comment.finished, [])
  await comment.emit('final', '')
  assert.deepEqual(comment.finished, ['批注前一段二批注后'])
  assert.equal(comment.editor.value, '主草稿')

  // Comment box with unconfirmed partial + empty final retains text without finishing
  const commentHeld = setup({ comment: true, value: '批注', selection: { start: 2, end: 2 } })
  commentHeld.controller.finish(() => commentHeld.finished.push(commentHeld.target.value))
  await commentHeld.emit('recording')
  await commentHeld.emit('segment', '一段')
  await commentHeld.emit('partial', '未确认')
  await commentHeld.emit('final', '')
  assert.equal(commentHeld.target.value, '批注一段未确认')
  assert.deepEqual(commentHeld.finished, [])
  assert.match(commentHeld.notices.at(-1), /未发送/)
})

test('cancel, overflow, timeout and hide keep committed segments safe and never send', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Multi-segment Esc cancels only the active preview and ignores late callbacks
  const esc = setup()
  await esc.emit('recording')
  await esc.emit('segment', '已提交段')
  await esc.emit('partial', '待取消预览')
  esc.controller.cancel()
  assert.equal(esc.editor.value, '前已提交段后')
  assert.equal(esc.editor.readOnly, false)
  await esc.emit('segment', '迟到')
  await esc.emit('final', '迟到末段')
  assert.equal(esc.editor.value, '前已提交段后')
  assert.deepEqual(esc.changes, ['已提交段'])

  // Overflow on a subsequent segment keeps previous segment and shows overflow dialog
  for (const mode of ['maxLength', 'richReject']) {
    let sheet
    const x = setup({
      rich: mode === 'richReject',
      maxLength: mode === 'maxLength' ? 9 : 40000,
      onReplace: mode === 'richReject' ? text => text === '超长第二段' ? false : true : undefined,
    })
    document.body = { append(el) { sheet = el } }
    document.createElement = () => ({
      setAttribute() {}, append(...children) { this.children = children },
      showModal() { this.open = true }, select() { this.selected = true },
    })
    await x.emit('recording')
    await x.emit('segment', '第一段')
    await x.emit('partial', '预览')
    await x.emit('segment', '超长第二段')
    assert.equal(x.editor.value, '前第一段后')
    assert.equal(sheet.open, true)
    assert.equal(sheet.children[1].value, '超长第二段')
    assert.equal(x.messages.at(-1).action, 'cancel')
    assert.equal(x.editor.readOnly, false)
    assert.deepEqual(x.submits, [])
  }

  // Timeout after segment with pending submit keeps text and warns without sending
  const timed = setup()
  await timed.emit('recording')
  await timed.emit('segment', '超时保留段')
  timed.controller.stop(true)
  t.mock.timers.tick((DESKTOP.work.composer.finalTimeoutSeconds + 1) * 1000)
  assert.equal(timed.editor.value, '前超时保留段后')
  assert.equal(timed.messages.at(-1).action, 'cancel')
  assert.deepEqual(timed.submits, [])
  assert.match(timed.notices.at(-1), /未发送/)

  // Hide after segment with pending submit preserves text and warns without sending
  const hidden = setup()
  await hidden.emit('recording')
  await hidden.emit('segment', '后台保留段')
  hidden.controller.stop(true)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  await Promise.resolve()
  assert.equal(hidden.editor.value, '前后台保留段后')
  assert.deepEqual(hidden.submits, [])
  assert.match(hidden.notices.at(-1), /未发送/)
})

test('cleanup on final segment with active English segment spacing only sends raw final text', async () => {
  const x = setup({
    value: '',
    selection: { start: 0, end: 0 },
    cleanup: async ({ text }) => ({ text: text === 'world' ? 'World.' : text }),
  })
  await x.emit('recording')
  await x.emit('segment', 'Hello.')
  x.controller.stop(true)
  await x.emit('final', 'world')
  assert.deepEqual(x.cleanupTexts, ['world'])
  assert.equal(x.editor.value, 'Hello. World.')
  assert.deepEqual(x.submits, ['Hello. World.'])
})

test('breakSentences splits only after Chinese full stops with following body and keeps segmentPrefix spacing', () => {
  assert.equal(breakSentences(''), '')
  assert.equal(breakSentences('只有一句。'), '只有一句。')
  assert.equal(breakSentences('第一句。第二句。'), '第一句。\n第二句。')
  assert.equal(breakSentences('第一句。第二句'), '第一句。\n第二句')
  assert.equal(breakSentences('一。。。二'), '一。。。\n二')
  assert.equal(breakSentences('一。。。'), '一。。。')
  assert.equal(breakSentences('他说：“好。”然后走了。'), '他说：“好。”\n然后走了。')
  assert.equal(breakSentences("他说：'好。'然后走了。"), "他说：'好。'\n然后走了。")
  assert.equal(breakSentences('他说：「好。」然后走了。'), '他说：「好。」\n然后走了。')
  assert.equal(breakSentences('他说：『好。』然后走了。'), '他说：『好。』\n然后走了。')
  assert.equal(breakSentences('他说:"好。"然后走了。'), '他说:"好。"\n然后走了。')
  assert.equal(breakSentences('他说：“好。。”’然后'), '他说：“好。。”’\n然后')
  assert.equal(breakSentences('他说：“好。”'), '他说：“好。”')
  assert.equal(breakSentences('一。\n二'), '一。\n二')
  assert.equal(breakSentences('一。\r\n二'), '一。\r\n二')
  assert.equal(breakSentences('一。  \n二'), '一。  \n二')
  assert.equal(breakSentences('一。\n\n二'), '一。\n\n二')
  assert.equal(breakSentences('一。  \t\u3000二'), '一。\n二')
  assert.equal(breakSentences('一。   '), '一。   ')
  assert.equal(breakSentences('一。二。\n三。四'), '一。\n二。\n三。\n四')
  assert.equal(breakSentences('Hello. World. 3.14! v1.2.3? 真的吗？太棒了！没有标点'), 'Hello. World. 3.14! v1.2.3? 真的吗？太棒了！没有标点')
  assert.equal(breakSentences('第一句。Hello. 3.14。第二句'), '第一句。\nHello. 3.14。\n第二句')

  const longInput = Array.from({ length: 1000 }, (_, i) => `第${i}句。`).join('')
  const expectedLong = Array.from({ length: 1000 }, (_, i) => `第${i}句。`).join('\n')
  assert.equal(breakSentences(longInput), expectedLong)

  assert.equal(segmentPrefix('Hello.', 6, true, 'world'), ' ')
  assert.equal(segmentPrefix('第一句。', 4, true, 'Hello'), '')
  assert.equal(segmentPrefix('第一句', 3, false, '第二句'), '')
})

test('stop (including shortcut) formats only the current take on final, preserves outside text/cursor/empty tail, and skips non-final endings', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(DESKTOP.work.composer.segmentPauseMs, 1200)
  assert.equal('paragraphPauseMs' in DESKTOP.work.composer, false)
  assert.equal('dictationSendCommand' in DESKTOP.work.composer, false)

  // Empty tail after multiple segments formats once in place and leaves outside Chinese periods untouched
  const emptyTail = setup({ value: '前文。替换区。后文。', selection: { start: 3, end: 7 } })
  emptyTail.button.offsetWidth = 24
  emptyTail.button.click = emptyTail.button.onclick
  await emptyTail.emit('recording')
  await emptyTail.emit('segment', '第一句。')
  t.mock.timers.tick(60_000)
  await emptyTail.emit('partial', '第二句。')
  assert.equal(emptyTail.editor.value, '前文。第一句。第二句。后文。')
  await emptyTail.emit('segment', '第二句。')
  assert.equal(emptyTail.editor.value, '前文。第一句。第二句。后文。')
  // Shortcut stop (Cmd+Shift+D)
  const stopKey = new Event('keydown', { cancelable: true })
  Object.assign(stopKey, { metaKey: true, shiftKey: true, code: 'KeyD', isComposing: false, repeat: false })
  window.dispatchEvent(stopKey)
  assert.equal(emptyTail.messages.at(-1).action, 'stop')
  await emptyTail.emit('final', '')
  assert.equal(emptyTail.editor.value, '前文。第一句。\n第二句。后文。')
  assert.equal(emptyTail.editor.selectionStart, 3 + '第一句。\n第二句。'.length)
  assert.equal(emptyTail.editor.selectionEnd, 3 + '第一句。\n第二句。'.length)
  assert.deepEqual(emptyTail.edits, [
    { text: '第一句。', start: 3, end: 7 },
    { text: '第二句。', start: 7, end: 11 },
    { text: '第一句。\n第二句。', start: 3, end: 11 },
  ])
  assert.deepEqual(emptyTail.submits, [])

  // Unchanged formatted output reuses the original final-segment edit path without rewriting committed segments
  const unchanged = setup({ value: '前。后。', selection: { start: 2, end: 2 } })
  await unchanged.emit('recording')
  await unchanged.emit('segment', '第一段，')
  unchanged.controller.stop(true)
  await unchanged.emit('final', '第二段。')
  assert.deepEqual(unchanged.edits, [
    { text: '第一段，', start: 2, end: 2 },
    { text: '第二段。', start: 6, end: 6 },
  ])
  assert.deepEqual(unchanged.submits, ['前。第一段，第二段。后。'])

  // Long pause + over/OVER remain ordinary text, never break during recording, never stop or auto-send
  for (const text of ['over', 'OVER！', '说完了over', '第一段。over第二段。', 'done over?']) {
    const x = setup({ value: '', selection: { start: 0, end: 0 } })
    await x.emit('recording')
    await x.emit('segment', '前。')
    t.mock.timers.tick(60_000)
    await x.emit('partial', text)
    assert.equal(x.editor.value, '前。' + text)
    await x.emit('segment', text)
    assert.equal(x.editor.value, '前。' + text)
    assert.equal(x.messages.length, 1)
    assert.deepEqual(x.submits, [])
    x.controller.stop(false)
    await x.emit('final', '')
    const expected = '前。\n' + (text === '第一段。over第二段。' ? '第一段。\nover第二段。' : text)
    assert.equal(x.editor.value, expected)
    assert.deepEqual(x.submits, [])
  }

  // Visible partial fallback on final('') and truncated final formats without auto-submitting
  for (const [partial, finalText, expected] of [
    ['乙。丙。', '', '甲。\n乙。\n丙。'],
    ['乙。丙。丁。', '丁。', '甲。\n乙。\n丙。\n丁。'],
  ]) {
    const x = setup({ value: '首尾', selection: { start: 1, end: 1 } })
    await x.emit('recording')
    await x.emit('segment', '甲。')
    await x.emit('partial', partial)
    x.controller.stop(true)
    await x.emit('final', finalText)
    assert.equal(x.editor.value, '首' + expected + '尾')
    assert.deepEqual(x.submits, [])
    assert.match(x.notices.at(-1), /未发送/)
  }

  // Cancel, error, timeout and hide never apply sentence breaks
  for (const outcome of ['cancel', 'error', 'timeout', 'hide']) {
    const x = setup({ value: '', selection: { start: 0, end: 0 } })
    await x.emit('recording')
    await x.emit('segment', '甲。乙。')
    if (outcome === 'cancel') {
      x.controller.cancel()
    } else if (outcome === 'error') {
      await x.emit('error', '中断')
    } else if (outcome === 'timeout') {
      x.controller.stop(true)
      t.mock.timers.tick((DESKTOP.work.composer.finalTimeoutSeconds + 1) * 1000)
    } else {
      x.controller.stop(true)
      document.hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    }
    assert.equal(x.editor.value, '甲。乙。')
    assert.deepEqual(x.submits, [])
  }

  // Comment box multi-segment finish formats on empty tail and calls finish once
  const comment = setup({ comment: true, value: '评前评后', selection: { start: 2, end: 2 } })
  assert.equal(comment.controller.finish(() => comment.finished.push(comment.target.value)), true)
  await comment.emit('recording')
  await comment.emit('segment', '第一句。')
  await comment.emit('segment', '第二句。')
  await comment.emit('final', '')
  assert.deepEqual(comment.finished, ['评前第一句。\n第二句。评后'])
  assert.equal(comment.editor.value, '主草稿')
})

test('sentence-break overflow or rich reject preserves unformatted transcript, and true overflow shows unformatted dialog', async () => {
  // Single-segment final where newline pushes over maxLength keeps unformatted text and submits
  const single = setup({ value: '前原文后', selection: { start: 1, end: 3 }, maxLength: 6 })
  await single.emit('recording')
  single.controller.stop(true)
  await single.emit('final', '一。二。')
  assert.equal(single.editor.value, '前一。二。后')
  assert.deepEqual(single.submits, ['前一。二。后'])

  // Multi-segment non-empty final where newline pushes over maxLength keeps unformatted text without overflow dialog
  const multi = setup({ value: '', selection: { start: 0, end: 0 }, maxLength: 10 })
  await multi.emit('recording')
  await multi.emit('segment', '第一句。第二句。')
  multi.controller.stop(true)
  await multi.emit('final', '第三')
  assert.equal(multi.editor.value, '第一句。第二句。第三')
  assert.deepEqual(multi.submits, ['第一句。第二句。第三'])

  // Multi-segment empty tail where newline pushes over maxLength leaves committed text untouched
  const emptyOverflow = setup({ value: '', selection: { start: 0, end: 0 }, maxLength: 8 })
  await emptyOverflow.emit('recording')
  await emptyOverflow.emit('segment', '第一句。第二句。')
  emptyOverflow.controller.stop(true)
  await emptyOverflow.emit('final', '')
  assert.equal(emptyOverflow.editor.value, '第一句。第二句。')
  assert.deepEqual(emptyOverflow.submits, ['第一句。第二句。'])

  // Rich editor rejects formatted replacement with newline, accepts unformatted fallback
  const richFallback = setup({
    rich: true,
    value: '前 \uFFFC 后',
    selection: { start: 4, end: 4 },
    onReplace: text => !text.includes('\n'),
  })
  await richFallback.emit('recording')
  await richFallback.emit('segment', '第一句。')
  richFallback.controller.stop(true)
  await richFallback.emit('final', '第二句。')
  assert.equal(richFallback.editor.value, '前 \uFFFC 第一句。第二句。后')
  assert.deepEqual(richFallback.submits, ['前 \uFFFC 第一句。第二句。后'])

  // Rich editor rejects both formatted and unformatted -> overflow dialog shows unformatted final text
  let sheet
  const richBothFail = setup({
    rich: true,
    value: '前 \uFFFC 后',
    selection: { start: 4, end: 4 },
    onReplace: text => text === '第一句。',
  })
  document.body = { append(el) { sheet = el } }
  document.createElement = () => ({
    setAttribute() {}, append(...children) { this.children = children },
    showModal() { this.open = true }, select() { this.selected = true },
  })
  await richBothFail.emit('recording')
  await richBothFail.emit('segment', '第一句。')
  richBothFail.controller.stop(true)
  await richBothFail.emit('final', '第二句。')
  assert.equal(sheet.open, true)
  assert.equal(sheet.children[1].value, '第二句。')
  assert.equal(richBothFail.editor.value, '前 \uFFFC 第一句。后')
  assert.deepEqual(richBothFail.submits, [])

  // Unformatted text itself exceeds maxLength -> overflow dialog shows unformatted text
  sheet = undefined
  const trueOverflow = setup({ value: '', selection: { start: 0, end: 0 }, maxLength: 5 })
  document.body = { append(el) { sheet = el } }
  document.createElement = () => ({
    setAttribute() {}, append(...children) { this.children = children },
    showModal() { this.open = true }, select() { this.selected = true },
  })
  await trueOverflow.emit('recording')
  trueOverflow.controller.stop(true)
  await trueOverflow.emit('final', '第一句。第二句。')
  assert.equal(sheet.open, true)
  assert.equal(sheet.children[1].value, '第一句。第二句。')
  assert.equal(trueOverflow.editor.value, '')
  assert.deepEqual(trueOverflow.submits, [])

  // Long multi-segment recording formats accurately once at final with no trailing newline
  const longTake = setup({ value: '', selection: { start: 0, end: 0 } })
  await longTake.emit('recording')
  const parts = Array.from({ length: 120 }, (_, i) => `第${i}句。`)
  for (let i = 0; i < parts.length - 1; i += 2) {
    await longTake.emit('segment', parts[i] + parts[i + 1])
  }
  longTake.controller.stop(false)
  await longTake.emit('final', '')
  assert.equal(longTake.editor.value, parts.join('\n'))
  assert.deepEqual(longTake.submits, [])
})
