import { t } from '../i18n.js'
import { workspacePath } from './workspace-path.js'
import { element } from './elements.js'
import { apiId } from '../../providers/algorithms/catalog.js'
import { decodeDraft } from '../../work/algorithms/composer.js'
import { isReservedSpellCommand } from '../../work/algorithms/spells.js'

const SPELL_TEXT = /^\s*\/spell(?:\s|$)/
const SPELL_ENVELOPE = /^\s*\/spell(?:\s|$|\x1e)/
const SPELL_NAME = /^[a-z][a-z0-9-]+$/
const TOKEN_RE = /(?:^|\s)([@$/#])([^\s@$]*)$/
export const isSpellText = text => typeof text === 'string' && SPELL_TEXT.test(text)
export const isSpellDraft = draft => typeof draft === 'string' && SPELL_ENVELOPE.test(draft) &&
  (!draft.includes('\x1e') || SPELL_TEXT.test(decodeDraft(draft).text))

function sameRows(a, b) {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && (a[i].label !== b[i].label || a[i].hint !== b[i].hint || a[i].run !== b[i].run || a[i].issue !== b[i].issue)) return false
  }
  return true
}

export function createComposerMenu({ editor, menu, attachments, voice, workspace, add, citeIssue, notice, newSession, draftEditor }) {
  let generation = 0, timer, selected = 0, items = [], token = null, lastTrigger = ''
  let cachedSpells = null, cachedSpellsLen = -1, spellItems = []
  const builtinItems = [
    ['compact', '压缩当前上下文', '/compact'],
    ['new', '新建会话', () => newSession(workspace.view().project.id)],
    ['poteto', '急急如律令，恭请土豆姐降临！', '/poteto '],
    ['bloodlust', '开嗜血！爆发全交，今晚就过！', '/bloodlust '],
    ['spell', () => t('spellbook.menuHint'), '/spell '],
    ['model', '选择模型和思考强度', () => document.getElementById('modelPicker').click()],
    ...(attachments ? [['attach', '添加文件或文件夹', () => document.getElementById('attach').click()]] : []),
    ...(voice ? [['voice', '开始语音输入', () => document.getElementById('dictate').click()]] : []),
  ].map(([label, hint, run]) => ({ label, hint, run }))
  function customSpells(raw) {
    if (!Array.isArray(raw) || !raw.length) return []
    if (raw === cachedSpells && raw.length === cachedSpellsLen) return spellItems
    const maxName = __WORK_COMPOSER__?.spells?.maxNameChars
    const seen = new Set()
    const next = []
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i]
      const cmd = typeof entry?.cmd === 'string' ? entry.cmd : ''
      if (!cmd || seen.has(cmd) || isReservedSpellCommand(cmd) || !SPELL_NAME.test(cmd) ||
          (maxName && cmd.length > maxName)) continue
      seen.add(cmd)
      next.push({ label: cmd, hint: typeof entry.hint === 'string' ? entry.hint : '', run: '/' + cmd + ' ' })
    }
    cachedSpells = raw
    cachedSpellsLen = raw.length
    spellItems = next
    return next
  }
  function close() {
    generation++
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    if (!items.length && !token && menu.hidden) return
    items = []
    token = null
    lastTrigger = ''
    menu.hidden = true
    editor.removeAttribute('aria-activedescendant')
  }
  function choose(index) {
    const item = items[index]
    if (!item || !token) return
    const { start, end } = token
    const cursor = draftEditor().selection()
    if (editor.readOnly || cursor.start !== end || cursor.end !== end) return close()
    close()
    if (item.issue) {
      citeIssue(item.issue, start, end)
    } else if (typeof item.run === 'string') {
      const text = /^\s/.test(editor.value.slice(end)) ? item.run.trimEnd() : item.run
      draftEditor().replace(text, start, end)
      // Replacing the token emits input synchronously and may reopen the menu.
      close()
    } else if (item.run) {
      if (draftEditor().replace('', start, end)) item.run()
    } else {
      const mention = (item.kind === 'skill' ? '$' : '@') + item.label
      add([{ ...item, mention }], start, end)
    }
  }
  function highlight(index) {
    selected = (index + items.length) % items.length
    const children = menu.children
    for (let i = 0; i < children.length; i++) children[i].setAttribute('aria-selected', String(i === selected))
    const row = children[selected]
    editor.setAttribute('aria-activedescendant', row.id)
    row.scrollIntoView({ block: 'nearest' })
  }
  function show(rows, trigger, prevItems = null) {
    items = rows
    if (!items.length) return close()
    if (prevItems && sameRows(prevItems, items)) {
      lastTrigger = trigger
      menu.hidden = false
      if (trigger === '#') {
        selected = -1
        editor.removeAttribute('aria-activedescendant')
      } else if (selected < 0 || selected >= items.length) highlight(0)
      return
    }
    const nodes = new Array(items.length)
    for (let index = 0; index < items.length; index++) {
      const { label, hint } = items[index]
      const option = element('button')
      option.type = 'button'
      option.id = 'completion-' + index
      option.tabIndex = -1
      option.setAttribute('role', 'option')
      option.append(element('span', trigger + label, 'truncate'))
      if (hint) option.append(element('small', hint))
      option.onmousedown = event => event.preventDefault()
      option.onclick = () => choose(index)
      if (trigger !== '#') option.onmousemove = () => { if (selected !== index) highlight(index) }
      nodes[index] = option
    }
    menu.replaceChildren(...nodes)
    lastTrigger = trigger
    menu.hidden = false
    // A typed or pasted #24 is ordinary text. Require a click, Tab or an
    // explicit keyboard selection before Enter can insert a reference.
    if (trigger === '#') selected = -1
    else highlight(0)
  }
  function update() {
    const prevItems = menu.hidden ? null : items
    const prevTrigger = lastTrigger
    const { start, end } = draftEditor().selection()
    if (editor.readOnly || start !== end) return close()
    const value = editor.value
    const match = TOKEN_RE.exec(end === value.length ? value : value.slice(0, end))
    if (!match) return close()
    const [, trigger, query] = match
    const tokenStart = end - query.length - 1
    if (trigger === '/' && tokenStart) return close()
    const view = workspace.view()
    const api = apiId(view.thread?.provider)
    if (api && trigger !== '/') return close()
    generation++
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    token = { start: tokenStart, end }
    const reuse = trigger === prevTrigger ? prevItems : null
    if (trigger === '#') {
      const { issues } = view.state
      if (!issues || query.includes('#')) return close()
      const term = query.toLowerCase()
      const matches = issues.filter(issue => String(issue.id).startsWith(term) || issue.title.toLowerCase().includes(term))
      const exact = matches.findIndex(issue => String(issue.id) === term)
      if (exact > 0) matches.unshift(...matches.splice(exact, 1))
      show(matches.slice(0, __WORK_COMPOSER__.maxSuggestions)
        .map((issue, i) => ({ issue, label: issue.id + ' ' + issue.title,
          hint: issue.count + ' 条共享内容' + (i ? '' : ' · Tab 引用') })), trigger, reuse)
      return
    }
    if (trigger === '/') {
      const term = query.toLowerCase()
      const rows = []
      for (let i = 0; i < builtinItems.length; i++) {
        const entry = builtinItems[i]
        if (!entry.label.startsWith(term) || (api && (entry.label === 'compact' || entry.label === 'attach'))) continue
        rows.push(typeof entry.hint === 'function' ? { ...entry, hint: entry.hint() } : entry)
      }
      const custom = customSpells(view.state?.spells)
      for (let i = 0; i < custom.length; i++) {
        const entry = custom[i]
        if (!term || entry.label.startsWith(term)) rows.push(entry)
      }
      show(rows, trigger, reuse)
      return
    }
    if (!attachments) return close()
    const root = workspacePath(view.project, view.thread)
    if (!root) return close()
    if (!menu.hidden) { items = []; lastTrigger = ''; menu.hidden = true; editor.removeAttribute('aria-activedescendant') }
    const revision = generation
    timer = setTimeout(async () => {
      timer = undefined
      try {
        const rows = await attachments.postMessage({ action: 'suggest', root,
          trigger, query, provider: view.thread.provider })
        if (revision === generation) show(rows, trigger)
      } catch (error) {
        if (revision === generation) notice(error.message || '读取引用失败。', true)
      }
    }, 100)
  }
  editor.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || !items.length || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
    if (selected < 0 && event.key === 'Enter') return close()
    if (['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape'].includes(event.key)) {
      event.preventDefault()
      if (event.key === 'Escape') close()
      else if (event.key === 'Enter' || event.key === 'Tab') choose(Math.max(0, selected))
      else highlight(event.key === 'ArrowUp' ? Math.max(0, selected) - 1 : selected + 1)
    } else close()
  })
  editor.addEventListener('blur', close)
  editor.addEventListener('click', update)
  editor.addEventListener('compositionstart', close)
  editor.addEventListener('compositionend', update)
  return { update, close }
}
