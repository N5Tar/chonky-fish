import { t } from '../i18n.ts'
import { workspacePath } from './workspace-path.ts'
import { element } from './elements.ts'
import { apiId } from '../../providers/algorithms/catalog.ts'
import { decodeDraft } from '../../work/algorithms/composer.ts'
import type { DraftFile, DraftFileKind, DraftIssueReference } from '../../work/composer-types.ts'
import { isReservedSpellCommand } from '../../work/algorithms/spells.ts'

declare const __WORK_COMPOSER__: {
  readonly maxSuggestions: number
  readonly spells?: {
    readonly maxNameChars?: number
  }
}

export interface SuggestPort {
  postMessage(message: {
    readonly action: 'suggest'
    readonly root: string
    readonly trigger: string
    readonly query: string
    readonly provider: string | undefined
  }): Promise<MenuRow[]>
}

export interface MenuIssue extends DraftIssueReference {
  readonly count: number
}

export interface MenuSpellInput {
  readonly cmd?: unknown
  readonly hint?: unknown
}

export interface MenuRow {
  readonly label: string
  readonly hint?: string | (() => string)
  readonly run?: string | (() => void)
  readonly issue?: MenuIssue
  readonly path?: string
  readonly kind?: DraftFileKind
}

export interface ComposerMenuView {
  readonly project?: { readonly id?: string; readonly path?: string; readonly scratch?: boolean; readonly unavailable?: boolean } | null
  readonly thread?: { readonly provider?: string; readonly worktreePath?: string; readonly worktreeUnavailable?: boolean; readonly worktreeCleaned?: boolean } | null
  readonly state?: {
    readonly issues?: readonly MenuIssue[]
    readonly spells?: readonly MenuSpellInput[]
  } | null
}

export interface ComposerMenuDraftEditor {
  selection(): { readonly start: number; readonly end: number }
  replace(text: string, start: number, end: number): boolean
}

export interface ComposerMenuOptions {
  readonly editor: HTMLTextAreaElement
  readonly menu: HTMLElement
  readonly attachments?: SuggestPort
  readonly voice?: unknown
  readonly workspace: { view(): ComposerMenuView }
  readonly add: (files: readonly DraftFile[], start: number, end: number) => boolean | undefined
  readonly citeIssue: (issue: MenuIssue, start: number, end: number) => void
  readonly notice: (text: string, error?: boolean) => void
  readonly newSession: (projectId: string | undefined) => void
  readonly draftEditor: () => ComposerMenuDraftEditor
}

export interface ComposerMenuController {
  update(): void
  close(): void
}

const SPELL_TEXT = /^\s*\/spell(?:\s|$)/
const SPELL_ENVELOPE = /^\s*\/spell(?:\s|$|\x1e)/
const SPELL_NAME = /^[a-z][a-z0-9-]+$/
const TOKEN_RE = /(?:^|\s)([@$/#])([^\s@$]*)$/

export const isSpellText = (text: unknown): text is string => typeof text === 'string' && SPELL_TEXT.test(text)
export const isSpellDraft = (draft: unknown): draft is string => typeof draft === 'string' && SPELL_ENVELOPE.test(draft) &&
  (!draft.includes('\x1e') || SPELL_TEXT.test(decodeDraft(draft).text))

function errorMessage(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message
  }
  return fallback
}

function sameRows(a: readonly MenuRow[] | null, b: readonly MenuRow[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!, right = b[i]!
    if (left !== right && (left.label !== right.label || left.hint !== right.hint || left.run !== right.run || left.issue !== right.issue)) {
      return false
    }
  }
  return true
}

export function createComposerMenu({
  editor,
  menu,
  attachments,
  voice,
  workspace,
  add,
  citeIssue,
  notice,
  newSession,
  draftEditor,
}: ComposerMenuOptions): ComposerMenuController {
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let selected = 0
  let items: MenuRow[] = []
  let token: { start: number; end: number } | null = null
  let lastTrigger = ''
  let cachedSpells: readonly MenuSpellInput[] | null = null
  let cachedSpellsLen = -1
  let spellItems: MenuRow[] = []

  const builtinItems: readonly MenuRow[] = [
    { label: 'compact', hint: '压缩当前上下文', run: '/compact' },
    { label: 'new', hint: '新建会话', run: () => newSession(workspace.view().project?.id) },
    { label: 'poteto', hint: '急急如律令，恭请土豆姐降临！', run: '/poteto ' },
    { label: 'bloodlust', hint: '开嗜血！爆发全交，今晚就过！', run: '/bloodlust ' },
    { label: 'spell', hint: () => t('spellbook.menuHint'), run: '/spell ' },
    { label: 'model', hint: '选择模型和思考强度', run: () => document.getElementById('modelPicker')?.click() },
    ...(attachments ? [{ label: 'attach', hint: '添加文件或文件夹', run: () => document.getElementById('attach')?.click() }] : []),
    ...(voice ? [{ label: 'voice', hint: '开始语音输入', run: () => document.getElementById('dictate')?.click() }] : []),
  ]

  function customSpells(raw: readonly MenuSpellInput[] | undefined): MenuRow[] {
    if (!Array.isArray(raw) || !raw.length) return []
    if (raw === cachedSpells && raw.length === cachedSpellsLen) return spellItems
    const maxName = __WORK_COMPOSER__?.spells?.maxNameChars
    const seen = new Set<string>()
    const next: MenuRow[] = []
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i]
      const cmd = typeof entry?.cmd === 'string' ? entry.cmd : ''
      if (!cmd || seen.has(cmd) || isReservedSpellCommand(cmd) || !SPELL_NAME.test(cmd) ||
          (maxName && cmd.length > maxName)) continue
      seen.add(cmd)
      next.push({ label: cmd, hint: typeof entry?.hint === 'string' ? entry.hint : '', run: '/' + cmd + ' ' })
    }
    cachedSpells = raw
    cachedSpellsLen = raw.length
    spellItems = next
    return next
  }

  function close(): void {
    generation++
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    if (!items.length && !token && menu.hidden) return
    items = []
    token = null
    lastTrigger = ''
    menu.hidden = true
    editor.removeAttribute('aria-activedescendant')
  }

  function choose(index: number): void {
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
    } else if (item.path && item.kind) {
      const mention = (item.kind === 'skill' ? '$' : '@') + item.label
      add([{ path: item.path, kind: item.kind, mention }], start, end)
    }
  }

  function highlight(index: number): void {
    selected = (index + items.length) % items.length
    const children = menu.children
    for (let i = 0; i < children.length; i++) children[i]!.setAttribute('aria-selected', String(i === selected))
    const row = children[selected]
    if (!row) return
    editor.setAttribute('aria-activedescendant', row.id)
    row.scrollIntoView({ block: 'nearest' })
  }

  function show(rows: MenuRow[], trigger: string, prevItems: readonly MenuRow[] | null = null): void {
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
    const nodes: HTMLButtonElement[] = new Array(items.length)
    for (let index = 0; index < items.length; index++) {
      const { label, hint } = items[index]!
      const option: HTMLButtonElement = element('button')
      option.type = 'button'
      option.id = 'completion-' + index
      option.tabIndex = -1
      option.setAttribute('role', 'option')
      option.append(element('span', trigger + label, 'truncate'))
      if (typeof hint === 'string' && hint) option.append(element('small', hint))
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

  function update(): void {
    const prevItems = menu.hidden ? null : items
    const prevTrigger = lastTrigger
    const { start, end } = draftEditor().selection()
    if (editor.readOnly || start !== end) return close()
    const value = editor.value
    const match = TOKEN_RE.exec(end === value.length ? value : value.slice(0, end))
    if (!match) return close()
    const trigger = match[1]!
    const query = match[2]!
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
      const issues = view.state?.issues
      if (!issues || query.includes('#')) return close()
      const term = query.toLowerCase()
      const matches = issues.filter(issue => String(issue.id).startsWith(term) || issue.title.toLowerCase().includes(term))
      const exact = matches.findIndex(issue => String(issue.id) === term)
      if (exact > 0) matches.unshift(...matches.splice(exact, 1))
      show(matches.slice(0, __WORK_COMPOSER__.maxSuggestions)
        .map((issue, i) => ({
          issue,
          label: issue.id + ' ' + issue.title,
          hint: t(i ? 'issues.menu.count' : 'issues.menu.countWithTab', { count: issue.count }),
        })), trigger, reuse)
      return
    }
    if (trigger === '/') {
      const term = query.toLowerCase()
      const rows: MenuRow[] = []
      for (let i = 0; i < builtinItems.length; i++) {
        const entry = builtinItems[i]!
        if (!entry.label.startsWith(term) || (api && (entry.label === 'compact' || entry.label === 'attach'))) continue
        rows.push(typeof entry.hint === 'function' ? { ...entry, hint: entry.hint() } : entry)
      }
      const custom = customSpells(view.state?.spells)
      for (let i = 0; i < custom.length; i++) {
        const entry = custom[i]!
        if (!term || entry.label.startsWith(term)) rows.push(entry)
      }
      show(rows, trigger, reuse)
      return
    }
    if (!attachments) return close()
    const root: string | undefined = workspacePath(view.project, view.thread)
    if (!root) return close()
    if (!menu.hidden) { items = []; lastTrigger = ''; menu.hidden = true; editor.removeAttribute('aria-activedescendant') }
    const revision = generation
    timer = setTimeout(async () => {
      timer = undefined
      try {
        const rows = await attachments.postMessage({
          action: 'suggest',
          root,
          trigger,
          query,
          provider: view.thread?.provider,
        })
        if (revision === generation) show(rows, trigger)
      } catch (error) {
        if (revision === generation) notice(errorMessage(error, '读取引用失败。'), true)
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
