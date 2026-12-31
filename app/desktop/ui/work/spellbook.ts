import { onLocaleChange, t } from '../i18n.ts'
import { element } from './elements.ts'
import {
  hasThreadHistory,
  type SpellDraft,
  type SpellLimits,
  type ThreadLike,
} from './algorithms/spell-forge-inline.ts'
import type { SpellCategory } from '../../work/algorithms/spells.ts'
import {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpellForPreview,
  getBuiltinSpells,
  getSpellLimits,
  guardSpellBody,
  makeIcon,
  makeSigil,
  normalizeCategory,
  normalizeCmdInput,
  parseSpellCommand,
  validateSpellDraft,
  type BuiltinSpellSpec,
  type SpellFieldKey,
} from './spellbook-rules.ts'

export interface SpellbookWorkspace {
  view(): { readonly ready?: boolean; readonly thread?: ThreadLike | null }
  spells(input: Record<string, unknown>): Promise<unknown>
}

export interface MountSpellbookOptions {
  readonly dialog?: Pick<EventTarget, 'addEventListener'> | null
  readonly isOpen: () => boolean
}

type ScopeFilter = 'all' | 'builtin' | 'custom'
type CategoryFilter = 'all' | SpellCategory
type SpellCatOrBuiltin = 'builtin' | SpellCategory

interface IndexedSpell {
  readonly id: string
  readonly cmd: string
  readonly hint: string
  readonly body: string
  readonly category: SpellCatOrBuiltin
  readonly sigil: string
  readonly builtin: boolean
  readonly expand?: (request?: string) => string
  readonly revision?: number
  readonly uses?: number
  readonly charCount: number
  readonly snippet: string
  readonly searchKey: string
  readonly menuKey: string
}

interface MeterParts {
  readonly wrap: HTMLDivElement
  readonly bar: HTMLProgressElement
  readonly text: HTMLSpanElement
}

interface CatPicker {
  readonly row: HTMLDivElement
  readonly sync: (sel: SpellCategory) => void
}

interface SpellFieldGroup {
  readonly cmd: HTMLInputElement
  readonly hint: HTMLInputElement
  readonly body: HTMLTextAreaElement
  readonly bodyLbl: HTMLLabelElement
  readonly catLbl: HTMLSpanElement
  readonly cat: CatPicker
  readonly err: HTMLDivElement
  readonly row2: HTMLDivElement
  readonly clearInv: () => void
  readonly setValues: (d: SpellDraft) => void
  readonly focusField: (field: SpellFieldKey) => void
}

interface CardEntry {
  readonly card: HTMLElement
  readonly selectBtn: HTMLButtonElement
  readonly sigilBox: HTMLDivElement
  readonly cmd: HTMLSpanElement
  readonly badge: HTMLSpanElement
  readonly newPill: HTMLSpanElement
  readonly hint: HTMLParagraphElement
  readonly snippet: HTMLParagraphElement
  readonly meter: MeterParts
  readonly tryBtn: HTMLButtonElement
  sig: string
  sigilKey: string
  badgeKey: string
}

interface MenuCandidate {
  readonly cmd: string
  readonly hint: string
  readonly kind: 'poteto' | 'bloodlust' | 'spell' | 'forge' | 'action'
  readonly spellId?: string
  readonly isNew?: boolean
}

interface MenuOptionRow {
  readonly btn: HTMLButtonElement
  readonly cmdEl: HTMLSpanElement
  readonly hintEl: HTMLSpanElement
  readonly newEl: HTMLSpanElement
  readonly tagEl: HTMLSpanElement | null
  readonly tagText: Text | null
  sig: string
}

interface UndoTarget {
  readonly id: string
  readonly revision: number | string
}

type PreviewState =
  | { readonly kind: 'idle'; readonly spell: null; readonly appendix: string; readonly raw: string }
  | { readonly kind: 'spell'; readonly spell: IndexedSpell; readonly appendix: string; readonly raw: string }
  | { readonly kind: 'native'; readonly cmd: 'compact' | 'new'; readonly spell: null; readonly appendix: string; readonly raw: string }
  | { readonly kind: 'forge'; readonly spell: null; readonly appendix: string; readonly raw: string }
  | { readonly kind: 'raw'; readonly spell: null; readonly appendix: string; readonly raw: string }

interface SpellbookUI {
  readonly shell: HTMLDivElement
  readonly openForgeBtn: HTMLButtonElement
  readonly searchInput: HTMLInputElement
  readonly clearSearchBtn: HTMLButtonElement
  readonly listBanner: HTMLDivElement
  readonly listBannerText: HTMLSpanElement
  readonly listRetryBtn: HTMLButtonElement
  readonly forge: HTMLElement
  readonly forgeSourceCard: HTMLDivElement
  readonly forgeSourceTitle: HTMLElement
  readonly forgeSourceHint: HTMLSpanElement
  readonly forgeFocusInput: HTMLInputElement
  readonly forgeFocusMeta: HTMLSpanElement
  readonly runForgeBtn: HTMLButtonElement
  readonly forgeDraftBox: HTMLElement | null
  readonly forgeDraftTag: HTMLSpanElement
  readonly forgeMeter: MeterParts
  readonly forgeFields: SpellFieldGroup
  readonly forgeNoticeNode: HTMLDivElement
  readonly learnBtn: HTMLButtonElement
  readonly reforgeBtn: HTMLButtonElement
  readonly scopeBtns: Readonly<Record<ScopeFilter, HTMLButtonElement>>
  readonly scopeCnts: Readonly<Record<ScopeFilter, HTMLSpanElement>>
  readonly catChips: HTMLDivElement
  readonly deck: HTMLElement
  readonly emptyNode: HTMLDivElement
  readonly emptyText: HTMLParagraphElement
  readonly emptyResetBtn: HTMLButtonElement
  readonly emptyForgeBtn: HTMLButtonElement
  readonly inspector: HTMLElement
  readonly inspBody: HTMLDivElement
  readonly inspSigil: HTMLDivElement
  readonly inspCmd: HTMLHeadingElement
  readonly inspBadge: HTMLSpanElement
  readonly inspUses: HTMLSpanElement
  readonly inspOrigin: HTMLParagraphElement
  readonly inspEditBtn: HTMLButtonElement
  readonly inspForgetBtn: HTMLButtonElement
  readonly inspCancelEdit: HTMLButtonElement
  readonly inspSaveEdit: HTMLButtonElement
  readonly inspViewActions: HTMLDivElement
  readonly inspEditActions: HTMLDivElement
  readonly inspStripLabel: HTMLSpanElement
  readonly inspStripCmd: HTMLSpanElement
  readonly inspStripHint: HTMLSpanElement
  readonly inspBodyLbl: HTMLSpanElement
  readonly inspMeter: MeterParts
  readonly inspBodyText: HTMLParagraphElement
  readonly inspViewBody: HTMLDivElement
  readonly inspForgetBar: HTMLDivElement
  readonly inspForgetMsg: HTMLSpanElement
  readonly inspForgetCancel: HTMLButtonElement
  readonly inspForgetDo: HTMLButtonElement
  readonly inspEditBody: HTMLDivElement
  readonly editFields: SpellFieldGroup
  readonly editMeter: MeterParts
  readonly sandbox: HTMLElement
  readonly slashMenu: HTMLDivElement
  readonly slashList: HTMLDivElement
  readonly sandboxInput: HTMLTextAreaElement
  readonly composerStatusDot: HTMLSpanElement
  readonly composerStatusText: HTMLSpanElement
  readonly dispatchUserBubble: HTMLDivElement
  readonly dispatchModelCard: HTMLDivElement
  readonly dispatchFxBanner: HTMLSpanElement
  readonly copyExpandedBtn: HTMLButtonElement
  readonly dispatchExpandedBody: HTMLParagraphElement
  readonly dispatchAppendixBox: HTMLDivElement
  readonly toastPill: HTMLDivElement
  readonly toastTextNode: HTMLSpanElement
  readonly toastUndoBtn: HTMLButtonElement
  inspSigilKey: string
}

type AttrValue = string | number | boolean | null | undefined
type EventMap = { [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void }
interface ElementAttrs {
  readonly text?: string
  readonly id?: string
  readonly type?: string
  readonly htmlFor?: string
  readonly maxLength?: number
  readonly autocomplete?: string
  readonly spellcheck?: boolean
  readonly rows?: number
  readonly max?: number
  readonly value?: string | number
  readonly hidden?: boolean
  readonly tabIndex?: number
  readonly readOnly?: boolean
  readonly role?: string
  readonly on?: EventMap
  readonly [attr: `data-${string}`]: AttrValue
  readonly [attr: `aria-${string}`]: AttrValue
}

const KNOWN_CATS: ReadonlySet<string> = new Set(SPELL_CATEGORIES)
const btnLabels = new WeakMap<HTMLButtonElement, HTMLSpanElement>()

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
const errorMessage = (error: unknown, fallback: string): string =>
  isRecord(error) && typeof error.message === 'string' && error.message ? error.message : fallback
const catText = (cat: string): string =>
  t('spellbook.cat.' + (KNOWN_CATS.has(cat) || cat === 'builtin' ? cat : 'spark'))
const keyText = (name: string): string => t('spellbook.' + name)
const setCaretEnd = (input: HTMLInputElement | HTMLTextAreaElement): void => {
  const end = input.value.length
  input.focus()
  input.setSelectionRange(end, end)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  attrs?: ElementAttrs | null,
  ...kids: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = element(tag, '', cls || '')
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'text') node.textContent = String(v)
      else if (k === 'on') {
        for (const [ev, fn] of Object.entries(v as EventMap)) {
          if (typeof fn === 'function') node.addEventListener(ev, fn as EventListener)
        }
      } else if (k === 'hidden') node.hidden = Boolean(v)
      else if (k === 'tabIndex' && typeof v === 'number') node.tabIndex = v
      else if (k === 'spellcheck' && typeof v === 'boolean') node.spellcheck = v
      else if (k === 'id' && typeof v === 'string') node.id = v
      else if (k === 'htmlFor' && node instanceof HTMLLabelElement) node.htmlFor = String(v)
      else if (k === 'type' && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) node.type = String(v)
      else if (k === 'autocomplete' && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) node.setAttribute('autocomplete', String(v))
      else if (k === 'maxLength' && typeof v === 'number' && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) node.maxLength = v
      else if (k === 'rows' && typeof v === 'number' && node instanceof HTMLTextAreaElement) node.rows = v
      else if (k === 'readOnly' && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) node.readOnly = Boolean(v)
      else if (k === 'value' && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLProgressElement)) {
        if (node instanceof HTMLProgressElement) node.value = Number(v)
        else node.value = String(v)
      } else if (k === 'max' && node instanceof HTMLProgressElement) node.max = Number(v)
      else node.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const kid of kids) if (kid) node.append(kid)
  return node
}

function mkBtn(
  label: string | null | undefined,
  cls: string,
  icon: string | null,
  onClick?: (event: MouseEvent) => void,
  attrs?: ElementAttrs,
): HTMLButtonElement {
  const span = label === null || label === undefined ? null : element('span', label)
  const btn = el(
    'button',
    cls,
    { type: 'button', on: onClick ? { click: onClick } : undefined, ...attrs },
    icon ? makeIcon(icon) : null,
    span,
  )
  if (span) btnLabels.set(btn, span)
  return btn
}

const setBtnText = (btn: HTMLButtonElement, text: string): void => {
  const target = btnLabels.get(btn) || btn
  if (target.textContent !== text) target.textContent = text
}

function mkMeter(max: number, wide: boolean): MeterParts {
  const bar = el('progress', 'sb-meter' + (wide ? ' is-wide' : ''), { max: Math.max(1, max), value: 0 })
  const text = element('span', '', 'sb-meter-text')
  return { wrap: el('div', 'sb-meter-inline', null, bar, text), bar, text }
}

function syncMeter(meter: MeterParts, len: number, max: number, label: string, over: boolean): void {
  const clamped = Math.min(Math.max(0, len), max)
  if (meter.bar.value !== clamped) meter.bar.value = clamped
  meter.bar.classList.toggle('is-over', over)
  meter.bar.classList.toggle('is-warn', !over && len > Math.floor(max * 0.83))
  if (meter.text.textContent !== label) meter.text.textContent = label
  meter.text.classList.toggle('is-over', over)
}

function indexBuiltin(sp: BuiltinSpellSpec): IndexedSpell {
  return {
    id: sp.id,
    cmd: sp.cmd,
    hint: sp.hint,
    body: sp.body,
    category: 'builtin',
    sigil: sp.sigil,
    builtin: true,
    expand: sp.expand,
    charCount: countSpellChars(sp.body),
    snippet: sp.body.replace(/\n+/g, ' '),
    searchKey: (sp.cmd + '\n' + sp.hint + '\n' + sp.body).toLowerCase(),
    menuKey: (sp.cmd + '\n' + sp.hint).toLowerCase(),
  }
}

function indexCustom(raw: Record<string, unknown>): IndexedSpell {
  const cmd = String(raw.cmd || '')
  const hint = String(raw.hint || '')
  const body = String(raw.body || '')
  const cat = normalizeCategory(raw.category)
  return {
    id: String(raw.id ?? ''),
    cmd,
    hint,
    body,
    category: cat,
    sigil: cat,
    builtin: false,
    revision: typeof raw.revision === 'number' ? raw.revision : undefined,
    uses: typeof raw.uses === 'number' && Number.isSafeInteger(raw.uses) ? raw.uses : 0,
    charCount: countSpellChars(body),
    snippet: body.replace(/\n+/g, ' '),
    searchKey: (cmd + '\n' + hint + '\n' + body).toLowerCase(),
    menuKey: (cmd + '\n' + hint).toLowerCase(),
  }
}

function readUndo(data: unknown): UndoTarget | null {
  if (!isRecord(data) || !isRecord(data.undo)) return null
  const { id, revision } = data.undo
  if (typeof id === 'string' && id && (typeof revision === 'number' || typeof revision === 'string')) {
    return { id, revision }
  }
  return null
}

function reconcile(parent: Element, nodes: readonly Node[]): void {
  let cur = parent.firstChild
  for (let i = 0; i < nodes.length; i++) {
    const next = nodes[i]
    if (cur === next) cur = cur.nextSibling
    else parent.insertBefore(next, cur)
  }
  while (cur) { const drop = cur; cur = cur.nextSibling; drop.remove() }
}

const isScopeFilter = (value: string | undefined): value is ScopeFilter =>
  value === 'all' || value === 'builtin' || value === 'custom'

const isCategoryFilter = (value: string | undefined): value is CategoryFilter =>
  value === 'all' || (typeof value === 'string' && KNOWN_CATS.has(value))

const IDLE_PREVIEW: PreviewState = { kind: 'idle', spell: null, appendix: '', raw: '' }

export function mountSpellbook(pane: Element, workspace: SpellbookWorkspace, { dialog, isOpen }: MountSpellbookOptions) {
  const limits: SpellLimits = getSpellLimits()
  const builtins: readonly IndexedSpell[] = getBuiltinSpells().map(indexBuiltin)
  let customSpells: IndexedSpell[] = []
  let allSpells: IndexedSpell[] = []
  let shown = false
  let labelsLocale = ''
  let listLoading = false
  let listLoaded = false
  let listError = ''
  let listSeq = 0
  let dataVersion = 0
  let scope: ScopeFilter = 'all'
  let category: CategoryFilter = 'all'
  let search = ''
  let searchLower = ''
  let selectedId = builtins[0].id
  let newSpellId = ''
  let editingId: string | null = null
  let editDraft: SpellDraft | null = null
  let editError = ''
  let editSaving = false
  let confirmForgetId: string | null = null
  let forgettingId: string | null = null
  let pendingUndo: UndoTarget | null = null
  let restoring = false
  let forgeOpen = false
  let forgeSeq = 0
  let forgeFocus = ''
  let forgeDraft: SpellDraft = { cmd: '', hint: '', body: '', category: 'spark' }
  let forgeHasCandidate = false
  let forgeLastCandidateBody = ''
  let forging = false
  let forgeSaving = false
  let forgeError = ''
  let forgeNotice = ''
  let menuOpen = false
  let menuSelected = 0
  let menuItems: MenuCandidate[] = []
  let menuToken: { readonly start: number; readonly end: number } | null = null
  let previewState: PreviewState = IDLE_PREVIEW
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let toastHasUndo = false
  let lastThreadId = workspace.view()?.thread?.id || ''

  const allMap = new Map<string, IndexedSpell>()
  const cmdMap = new Map<string, IndexedSpell>()
  const customCmdSet = new Set<string>()
  const presentCats = new Set<SpellCategory>()
  const catLower = new Map<SpellCatOrBuiltin, string>()
  const cardCache = new Map<string, CardEntry>()
  const catBtnCache = new Map<CategoryFilter, HTMLButtonElement>()
  const menuOptCache = new Map<string, MenuOptionRow>()
  const labels: (() => void)[] = []
  let ui: SpellbookUI | null = null

  const reg = (fn: () => void) => { labels.push(fn) }
  const tr = (node: HTMLElement, key: string, attr?: string, vars?: Record<string, string | number>) => reg(() => {
    const val = vars ? t('spellbook.' + key, vars) : keyText(key)
    if (attr) node.setAttribute(attr, val)
    else if (node instanceof HTMLButtonElement && btnLabels.has(node)) setBtnText(node, val)
    else node.textContent = val
  })

  const rebuildMap = () => {
    allMap.clear()
    cmdMap.clear()
    customCmdSet.clear()
    presentCats.clear()
    allSpells = [...builtins, ...customSpells]
    for (const s of builtins) {
      allMap.set(s.id, s)
      if (!cmdMap.has(s.cmd)) cmdMap.set(s.cmd, s)
    }
    for (const s of customSpells) {
      allMap.set(s.id, s)
      if (!cmdMap.has(s.cmd)) cmdMap.set(s.cmd, s)
      customCmdSet.add(s.cmd)
      if (s.category !== 'builtin') presentCats.add(s.category)
    }
  }
  rebuildMap()

  const findSpell = (id: string | null): IndexedSpell | null => (id ? allMap.get(id) || null : null)
  const findByCmd = (cmd: string): IndexedSpell | null => cmdMap.get(cmd) || null
  const currentThread = (): ThreadLike | null => workspace.view()?.thread || null
  const currentThreadId = (): string => currentThread()?.id || ''

  function mkCatPicker(onPick: (cat: SpellCategory) => void): CatPicker {
    const btns = new Map<SpellCategory, { readonly btn: HTMLButtonElement; readonly lbl: Text }>()
    const row = el('div', 'sb-cat-picker', {
      role: 'group',
      on: {
        click: e => {
          const b = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-cat]') : null
          const cat = b?.dataset.cat
          if (cat && KNOWN_CATS.has(cat)) onPick(normalizeCategory(cat))
        },
      },
    }, ...SPELL_CATEGORIES.map(cat => {
      const lbl = document.createTextNode('')
      const btn = el(
        'button', 'sb-cat-opt sb-tone',
        { type: 'button', 'data-cat': cat, 'aria-pressed': 'false' },
        el('span', 'sb-cat-dot', { 'aria-hidden': 'true' }), lbl,
      )
      btns.set(cat, { btn, lbl })
      return btn
    }))
    reg(() => {
      row.setAttribute('aria-label', keyText('field.category'))
      for (const c of SPELL_CATEGORIES) {
        const entry = btns.get(c)
        if (entry) entry.lbl.nodeValue = catText(c)
      }
    })
    return {
      row,
      sync(sel) {
        for (const c of SPELL_CATEGORIES) {
          btns.get(c)?.btn.setAttribute('aria-pressed', String(c === sel))
        }
      },
    }
  }

  function mkSpellFields(
    prefix: string,
    hintKey: string,
    bodyLabelFn: () => string,
    onInput: () => void,
    onCat: (cat: SpellCategory) => void,
  ): SpellFieldGroup {
    const cmd = el('input', 'sb-input is-slug', { id: prefix + 'Cmd', type: 'text', maxLength: limits.maxNameChars + 1, autocomplete: 'off', spellcheck: false })
    const hint = el('input', 'sb-input', { id: prefix + 'Hint', type: 'text', autocomplete: 'off' })
    const body = el('textarea', 'sb-textarea', { id: prefix + 'Body', rows: 4 })
    const cmdLbl = el('label', 'sb-field-label', { htmlFor: cmd.id })
    const hintLbl = el('label', 'sb-field-label', { htmlFor: hint.id })
    const bodyLbl = el('label', 'sb-field-label', { htmlFor: body.id })
    const catLbl = el('span', 'sb-field-label')
    const cat = mkCatPicker(onCat)
    const err = el('div', 'sb-error', { role: 'alert', hidden: true })
    tr(cmdLbl, 'field.cmd'); tr(cmd, 'field.cmdPlaceholder', 'placeholder')
    tr(hintLbl, hintKey); tr(hint, 'field.hintPlaceholder', 'placeholder')
    reg(() => { bodyLbl.textContent = bodyLabelFn() }); tr(catLbl, 'field.category')
    const inputs = [cmd, hint, body]
    const clearInv = () => { for (const n of inputs) n.removeAttribute('aria-invalid') }
    const handle = () => { clearInv(); onInput() }
    for (const n of inputs) n.addEventListener('input', handle)
    const row2 = el('div', 'sb-field-row', null,
      el('div', undefined, null, cmdLbl, el('div', 'sb-slug-wrap', null, element('span', '/', 'sb-slug-slash'), cmd)),
      el('div', undefined, null, hintLbl, hint),
    )
    return {
      cmd, hint, body, bodyLbl, catLbl, cat, err, row2, clearInv,
      setValues(d) { cmd.value = d.cmd; hint.value = d.hint; body.value = d.body; cat.sync(d.category); clearInv() },
      focusField(field) {
        const n = field === 'cmd' ? cmd : field === 'hint' ? hint : body
        n.setAttribute('aria-invalid', 'true')
        n.focus()
      },
    }
  }

  function ensureMounted(): SpellbookUI {
    if (ui) return ui
    const headTitle = el('h1', 'sb-title')
    const headLead = el('p', 'sb-lead')
    tr(headTitle, 'title')
    reg(() => {
      const parts = keyText('lead').split('/spell')
      if (parts.length === 2) {
        headLead.replaceChildren(document.createTextNode(parts[0]), element('code', '/spell', 'sb-inline-code'), document.createTextNode(parts[1]))
      } else headLead.textContent = keyText('lead')
    })
    const jumpSandboxBtn = mkBtn('', 'sb-btn is-ghost', null, () => {
      sandbox.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      sandboxInput.focus()
    })
    tr(jumpSandboxBtn, 'jumpSandbox')
    const openForgeBtn = mkBtn('', 'sb-btn-forge', 'sparkBtn', () => (forgeOpen ? closeForge() : openForge('')), { 'aria-expanded': 'false', 'aria-controls': 'sbForgeStudio' })
    tr(openForgeBtn, 'forgeBtn')
    const header = el('header', 'sb-head', null,
      el('div', 'sb-head-copy', null, headTitle, headLead),
      el('div', 'sb-head-actions', null, jumpSandboxBtn, openForgeBtn),
    )
    tr(header, 'title', 'aria-label')

    const searchInput = el('input', 'sb-search-input', {
      type: 'search', autocomplete: 'off', spellcheck: false,
      on: {
        input: () => {
          search = searchInput.value
          searchLower = search.trim().toLowerCase().replace(/^\/+/, '')
          clearSearchBtn.hidden = !search
          renderDeck()
        },
      },
    })
    tr(searchInput, 'searchPlaceholder', 'placeholder'); tr(searchInput, 'searchLabel', 'aria-label')
    const clearSearchBtn = mkBtn(null, 'sb-search-clear', 'close', () => {
      search = searchLower = searchInput.value = ''
      clearSearchBtn.hidden = true
      renderDeck()
      searchInput.focus()
    }, { hidden: true })
    tr(clearSearchBtn, 'clearSearch', 'aria-label')
    const searchWrap = el('div', 'sb-search-wrap', null, makeIcon('search', 'sb-search-icon'), searchInput, clearSearchBtn)

    const listBannerText = element('span')
    const listRetryBtn = mkBtn('', 'sb-btn is-ghost is-xs', 'refresh', () => { void loadList(true) })
    tr(listRetryBtn, 'retry')
    const listBanner = el('div', 'sb-banner', { role: 'status', hidden: true }, listBannerText, listRetryBtn)

    // Forge Studio
    const forgeTitle = el('h2', 'sb-forge-title')
    const forgeCloseBtn = mkBtn(null, 'sb-icon-close', 'close', closeForge)
    tr(forgeTitle, 'forge.title'); tr(forgeCloseBtn, 'forge.close', 'aria-label')
    const fStep = (num: string, key: string) => {
      const s = element('span')
      tr(s, key)
      return el('div', 'sb-step-label', null, element('span', num, 'sb-step-num'), s)
    }
    const forgeSourceTitle = element('strong')
    const forgeSourceHint = element('span')
    const forgeSourceCard = el('div', 'sb-source-card', null, forgeSourceTitle, forgeSourceHint)
    const forgeFocusInput = el('input', 'sb-input', {
      id: 'sbForgeFocus', 'data-settings-keys': 'true', type: 'text', autocomplete: 'off',
      on: {
        input: () => { forgeFocus = forgeFocusInput.value; forgeError = ''; syncForgeMeta() },
        keydown: e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); void requestForge(false) } },
      },
    })
    tr(forgeFocusInput, 'forge.focusPlaceholder', 'placeholder'); tr(forgeFocusInput, 'forge.focusLabel', 'aria-label')
    const forgeFocusMeta = element('span', '', 'sb-focus-meta')
    const runForgeBtn = mkBtn('', 'sb-btn is-secondary', 'sparkBtn', () => { void requestForge(false) })
    const forgeDraftTag = element('span', '', 'sb-draft-tag')
    const forgeMeter = mkMeter(limits.maxChars, false)
    const forgeFields = mkSpellFields(
      'sbDraft',
      'field.hintForge',
      () => t('spellbook.field.bodyLimit', { max: limits.maxChars }),
      () => {
        forgeDraft.cmd = forgeFields.cmd.value
        forgeDraft.hint = forgeFields.hint.value
        forgeDraft.body = forgeFields.body.value
        forgeError = ''
        syncForgeMeta()
      },
      cat => { forgeDraft.category = cat; forgeError = ''; forgeFields.cat.sync(cat); syncForgeMeta() },
    )
    tr(forgeFields.body, 'forge.draftPlaceholder', 'placeholder')
    const forgeNoticeNode = el('div', 'sb-note', { role: 'status', hidden: true })
    const learnBtn = mkBtn('', 'sb-btn is-primary', 'check', () => { void saveForgeDraft() })
    const reforgeBtn = mkBtn('', 'sb-btn is-ghost', 'refresh', () => { void requestForge(true) }); tr(reforgeBtn, 'forge.reforge')
    const tweakBtn = mkBtn('', 'sb-btn is-ghost', 'edit', () => forgeFields.body.focus()); tr(tweakBtn, 'forge.tweak')
    const forgeDraftBox = el('div', 'sb-draft-box', null,
      el('div', 'sb-draft-meta', null, forgeDraftTag, forgeMeter.wrap),
      forgeFields.row2, el('div', undefined, null, forgeFields.bodyLbl, forgeFields.body),
      el('div', undefined, null, forgeFields.catLbl, forgeFields.cat.row),
      forgeNoticeNode, forgeFields.err, el('div', 'sb-forge-actions', null, learnBtn, reforgeBtn, tweakBtn),
    )
    const forge = el('section', 'sb-forge', { id: 'sbForgeStudio', hidden: true },
      el('div', 'sb-forge-header', null, el('div', 'sb-forge-title-group', null, element('span', '/spell', 'sb-badge'), forgeTitle), forgeCloseBtn),
      el('div', 'sb-forge-body', null,
        el('div', 'sb-forge-col', null, fStep('1', 'forge.stepSource'), forgeSourceCard, fStep('2', 'forge.stepFocus'), el('div', 'sb-focus-wrap', null, forgeFocusInput, forgeFocusMeta), el('div', undefined, null, runForgeBtn)),
        el('div', 'sb-forge-col', null, fStep('3', 'forge.stepDraft'), forgeDraftBox),
      ),
    )
    tr(forge, 'forgeBtn', 'aria-label')

    // Filter Rail (segmented tabs + search, plus conditional purpose tags)
    const scopeDefs: readonly (readonly [ScopeFilter, string])[] = [
      ['all', 'scopeAll'], ['builtin', 'scopeBuiltin'], ['custom', 'scopeCustom'],
    ]
    const mkScope = (key: ScopeFilter, lk: string) => {
      const lbl = element('span')
      const cnt = element('span', '0', 'sb-seg-count')
      tr(lbl, lk)
      const btn = el('button', 'sb-seg-btn', { type: 'button', role: 'tab', 'data-scope': key, 'aria-selected': String(key === scope) }, lbl, cnt)
      return { btn, cnt }
    }
    const sAll = mkScope(scopeDefs[0][0], scopeDefs[0][1])
    const sBuiltin = mkScope(scopeDefs[1][0], scopeDefs[1][1])
    const sCustom = mkScope(scopeDefs[2][0], scopeDefs[2][1])
    const scopeBtns: Readonly<Record<ScopeFilter, HTMLButtonElement>> = { all: sAll.btn, builtin: sBuiltin.btn, custom: sCustom.btn }
    const scopeCnts: Readonly<Record<ScopeFilter, HTMLSpanElement>> = { all: sAll.cnt, builtin: sBuiltin.cnt, custom: sCustom.cnt }
    const scopeTabs = el('div', 'sb-segmented', {
      role: 'tablist',
      on: {
        click: e => {
          const b = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-scope]') : null
          const next = b?.dataset.scope
          if (isScopeFilter(next) && next !== scope) {
            scope = next
            if (scope === 'builtin') category = 'all'
            renderFilters()
            renderDeck()
          }
        },
      },
    }, sAll.btn, sBuiltin.btn, sCustom.btn)
    tr(scopeTabs, 'scopeLabel', 'aria-label')
    const catChips = el('div', 'sb-cat-chips', {
      role: 'group', hidden: true,
      on: {
        click: e => {
          const b = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-cat]') : null
          const next = b?.dataset.cat
          if (isCategoryFilter(next) && next !== category) { category = next; renderFilters(); renderDeck() }
        },
      },
    })
    tr(catChips, 'catFilterLabel', 'aria-label')
    const filterRail = el('div', 'sb-filter-rail', null, el('div', 'sb-toolbar', null, scopeTabs, searchWrap), catChips)
    tr(filterRail, 'scopeLabel', 'aria-label')

    // Deck (delegated clicks, cached cards)
    const emptyText = element('p')
    const emptyResetBtn = mkBtn('', 'sb-btn is-ghost', null, () => {
      scope = category = 'all'
      search = searchLower = searchInput.value = ''
      renderFilters()
      renderDeck()
    })
    const emptyForgeBtn = mkBtn('', 'sb-btn is-secondary', 'sparkBtn', () => openForge(''))
    const emptyNode = el('div', 'sb-empty', null, emptyText, el('div', 'sb-empty-actions', null, emptyResetBtn, emptyForgeBtn))
    const deck = el('section', 'sb-deck', {
      on: {
        click: e => {
          if (!(e.target instanceof Element)) return
          const tryBtn = e.target.closest('.sb-card-try')
          if (tryBtn) {
            e.stopPropagation()
            const id = tryBtn.closest<HTMLElement>('.sb-card')?.dataset.spellId
            if (id) loadIntoSandbox(id)
            return
          }
          const selBtn = e.target.closest('.sb-card-select')
          const id = selBtn?.closest<HTMLElement>('.sb-card')?.dataset.spellId
          if (id) selectCard(id)
        },
      },
    })
    tr(deck, 'deckLabel', 'aria-label')

    // Inspector (persistent view + edit shells; built-ins omit edit/forget buttons from DOM)
    const inspSigil = el('div', 'sb-sigil is-lg', { 'aria-hidden': 'true' })
    const inspCmd = el('h2', 'sb-inspector-cmd')
    const inspBadge = el('span', 'sb-pill')
    const inspUses = el('span', 'sb-meter-text')
    const inspOrigin = el('p', 'sb-inspector-origin')
    const inspTryBtn = mkBtn('', 'sb-btn is-secondary', 'play', () => { if (selectedId) loadIntoSandbox(selectedId) }); tr(inspTryBtn, 'insp.tryBtn')
    const inspCopyBtn = mkBtn('', 'sb-btn is-ghost', 'copy', () => {
      const sp = findSpell(selectedId)
      if (sp) void copyText(sp.body, t('spellbook.insp.copiedToast', { cmd: sp.cmd }))
    }); tr(inspCopyBtn, 'insp.copyBtn')
    const inspEditBtn = mkBtn('', 'sb-btn is-ghost', 'edit', () => {
      const sp = findSpell(selectedId)
      if (!sp || sp.builtin) return
      editingId = sp.id
      editDraft = { cmd: sp.cmd, hint: sp.hint, body: sp.body, category: normalizeCategory(sp.category) }
      editError = ''
      confirmForgetId = null
      renderInspector()
      editFields.hint.focus()
    }); tr(inspEditBtn, 'insp.editBtn')
    const inspForgetBtn = mkBtn('', 'sb-btn is-danger-soft', 'trash', () => { confirmForgetId = selectedId; renderInspector() }); tr(inspForgetBtn, 'insp.forgetBtn')
    const inspCancelEdit = mkBtn('', 'sb-btn is-ghost', null, () => { editingId = null; editDraft = null; editError = ''; renderInspector() }); tr(inspCancelEdit, 'insp.cancel')
    const inspSaveEdit = mkBtn('', 'sb-btn is-primary', null, () => { const sp = findSpell(editingId); if (sp) void saveEditedSpell(sp) })
    const inspViewActions = el('div', 'sb-inspector-actions', null, inspTryBtn, inspCopyBtn)
    const inspEditActions = el('div', 'sb-inspector-actions', { hidden: true }, inspCancelEdit, inspSaveEdit)
    const inspStripLabel = el('span', 'sb-menu-strip-label')
    const inspStripCmd = el('span', 'sb-menu-strip-cmd')
    const inspStripHint = el('span', 'sb-menu-strip-hint')
    const inspBodyLbl = el('span', 'sb-prompt-label')
    const inspMeter = mkMeter(limits.maxChars, true)
    const inspBodyText = el('p', 'sb-prompt-text')
    const inspViewBody = el('div', 'sb-prompt-well', null, el('div', 'sb-prompt-head', null, inspBodyLbl, inspMeter.wrap), inspBodyText)
    const inspForgetMsg = element('span')
    const inspForgetCancel = mkBtn('', 'sb-btn is-ghost is-xs', null, () => { confirmForgetId = null; renderInspector() }); tr(inspForgetCancel, 'insp.forgetCancel')
    const inspForgetDo = mkBtn('', 'sb-btn is-danger is-xs', null, () => { const sp = findSpell(confirmForgetId); if (sp) void forgetSpell(sp) })
    const inspForgetBar = el('div', 'sb-forget-bar', { role: 'alert', hidden: true }, inspForgetMsg, el('div', 'sb-forget-actions', null, inspForgetCancel, inspForgetDo))
    const editMeter = mkMeter(limits.maxChars, true)
    const editFields = mkSpellFields(
      'sbEdit',
      'field.hint',
      () => keyText('insp.bodyLabelEdit'),
      () => {
        if (!editDraft) return
        editDraft.cmd = editFields.cmd.value
        editDraft.hint = editFields.hint.value
        editDraft.body = editFields.body.value
        editError = ''
        syncEditLive()
      },
      cat => {
        if (!editDraft) return
        editDraft.category = cat
        editError = ''
        inspector.dataset.cat = cat
        editFields.cat.sync(cat)
        editFields.err.hidden = true
      },
    )
    const inspEditBody = el('div', 'sb-edit-grid', { hidden: true },
      editFields.row2,
      el('div', undefined, null, el('div', 'sb-prompt-head', null, editFields.bodyLbl, editMeter.wrap), editFields.body),
      el('div', undefined, null, editFields.catLbl, editFields.cat.row),
      editFields.err,
    )
    const inspBody = el('div', 'sb-inspector-body', null,
      el('div', 'sb-menu-strip', null, inspStripLabel, el('div', 'sb-menu-strip-item', null, inspStripCmd, inspStripHint)),
      inspViewBody,
    )
    const inspector = el('section', 'sb-inspector sb-tone', { hidden: true },
      el('div', 'sb-inspector-top', null,
        el('div', 'sb-inspector-id', null, inspSigil, el('div', 'sb-inspector-titles', null, el('div', 'sb-inspector-cmd-line', null, inspCmd, inspBadge, inspUses), inspOrigin)),
        inspViewActions, inspEditActions),
      inspBody,
    )
    tr(inspector, 'insp.label', 'aria-label')

    // Try Desk Sandbox
    const sandboxTitle = el('h2', 'sb-sandbox-title')
    const sandboxSub = el('div', 'sb-sandbox-sub')
    tr(sandboxTitle, 'sandbox.title'); tr(sandboxSub, 'sandbox.sub')
    const toggleMenuBtn = mkBtn('', 'sb-btn is-ghost is-xs', null, () => {
      if (menuOpen) { closeSlashMenu(); return }
      if (!sandboxInput.value.trim()) sandboxInput.value = '/'
      setCaretEnd(sandboxInput)
      updateSlashMenu(true)
    }); tr(toggleMenuBtn, 'sandbox.toggleMenu')
    const quickSpellBtn = mkBtn('', 'sb-btn is-ghost is-xs', null, () => {
      sandboxInput.value = '/spell '
      closeSlashMenu()
      syncComposerStatus()
      setCaretEnd(sandboxInput)
      updatePreviewFromInput()
    }); tr(quickSpellBtn, 'sandbox.quickSpell')
    const sHL = element('span'), sHR = element('span'), sFL = element('span'), sFR = element('span')
    tr(sHL, 'sandbox.menuMatch'); tr(sHR, 'sandbox.menuKeys'); tr(sFL, 'sandbox.menuFootLeft'); tr(sFR, 'sandbox.menuFootRight')
    const slashList = el('div', 'sb-slash-list', {
      id: 'sbSlashList', role: 'listbox',
      on: {
        mousedown: e => { if (e.target instanceof Element && e.target.closest('.sb-slash-opt')) e.preventDefault() },
        click: e => {
          const r = e.target instanceof Element ? e.target.closest<HTMLElement>('.sb-slash-opt') : null
          if (r) chooseMenuIndex(Number(r.dataset.idx))
        },
        mousemove: e => {
          const r = e.target instanceof Element ? e.target.closest<HTMLElement>('.sb-slash-opt') : null
          if (!r) return
          const i = Number(r.dataset.idx)
          if (i !== menuSelected) { menuSelected = i; highlightMenuOption(false) }
        },
      },
    })
    tr(slashList, 'sandbox.menuLabel', 'aria-label')
    const slashMenu = el('div', 'sb-slash-menu', { hidden: true }, el('div', 'sb-slash-head', null, sHL, sHR), slashList, el('div', 'sb-slash-foot', null, sFL, sFR))
    const sandboxInput = el('textarea', 'sb-composer-input', {
      id: 'sbSandboxInput', 'data-settings-keys': 'true', rows: 2, autocomplete: 'off', spellcheck: false,
      'aria-controls': 'sbSlashList', 'aria-autocomplete': 'list',
      on: {
        input: () => { updateSlashMenu(false); updatePreviewFromInput() },
        click: () => updateSlashMenu(false),
        keydown: e => {
          if (e.isComposing || e.keyCode === 229) return
          if (menuOpen && menuItems.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              menuSelected = (menuSelected + (e.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length
              highlightMenuOption(true)
            } else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); chooseMenuIndex(menuSelected) }
            else if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu() }
          } else if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault()
            runSandboxPreview()
          }
        },
      },
    })
    tr(sandboxInput, 'sandbox.inputLabel', 'aria-label'); tr(sandboxInput, 'sandbox.placeholder', 'placeholder')
    const composerStatusDot = el('span', 'sb-status-dot')
    const composerStatusText = element('span')
    const clearComposerBtn = mkBtn('', 'sb-btn is-ghost is-xs', null, () => {
      sandboxInput.value = ''
      closeSlashMenu()
      previewState = IDLE_PREVIEW
      syncComposerStatus()
      renderDispatch()
      sandboxInput.focus()
    }); tr(clearComposerBtn, 'sandbox.clear')
    const previewBtn = mkBtn('', 'sb-btn is-secondary is-xs', null, runSandboxPreview); tr(previewBtn, 'sandbox.previewBtn')
    const dispatchUserLabel = el('span', 'sb-dispatch-label')
    const dispatchUserBubble = el('div', 'sb-dispatch-bubble')
    const dispatchModelLabel = el('span', 'sb-dispatch-label')
    const dispatchFxBanner = el('span', 'sb-fx-banner', { hidden: true })
    tr(dispatchUserLabel, 'sandbox.bubbleLabel'); tr(dispatchModelLabel, 'sandbox.expandedLabel')
    const copyExpandedBtn = mkBtn('', 'sb-btn is-ghost is-xs', 'copy', () => {
      const text = expandedCopyText()
      if (text) void copyText(text, keyText('insp.copiedExpandedToast'))
    }); tr(copyExpandedBtn, 'insp.copyBtn')
    const dispatchExpandedBody = el('p', 'sb-dispatch-expanded')
    const dispatchAppendixBox = el('div', 'sb-dispatch-appendix', { hidden: true })
    const dispatchModelCard = el('div', 'sb-dispatch-card', null,
      el('div', 'sb-dispatch-head', null, dispatchModelLabel, el('div', 'sb-dispatch-head-right', null, dispatchFxBanner, copyExpandedBtn)),
      dispatchExpandedBody, dispatchAppendixBox,
    )
    const sandbox = el('section', 'sb-sandbox', null,
      el('div', 'sb-sandbox-head', null,
        el('div', 'sb-sandbox-title-wrap', null, sandboxTitle, sandboxSub),
        el('div', 'sb-quick-row', null, toggleMenuBtn, quickSpellBtn,
          mkBtn('/poteto', 'sb-btn is-ghost is-xs', null, () => loadIntoSandbox('poteto')),
          mkBtn('/bloodlust', 'sb-btn is-ghost is-xs', null, () => loadIntoSandbox('bloodlust')))),
      el('div', 'sb-sandbox-body', null, slashMenu,
        el('div', 'sb-composer-box', null, sandboxInput, el('div', 'sb-composer-bar', null,
          el('div', 'sb-composer-status', null, composerStatusDot, composerStatusText),
          el('div', 'sb-composer-actions', null, clearComposerBtn, previewBtn))),
        el('div', 'sb-dispatch-grid', null, el('div', 'sb-dispatch-card', null, el('div', 'sb-dispatch-head', null, dispatchUserLabel), dispatchUserBubble), dispatchModelCard)),
    )
    tr(sandbox, 'sandbox.title', 'aria-label')

    const footNote = el('footer', 'sb-foot'); tr(footNote, 'footNote', undefined, { max: limits.maxChars })
    const toastTextNode = element('span')
    const toastUndoBtn = mkBtn('', 'sb-toast-undo', null, () => { void restoreForgotten() }, { hidden: true }); tr(toastUndoBtn, 'insp.undo')
    const toastPill = el('div', 'sb-toast', { role: 'status', 'aria-live': 'polite', hidden: true }, toastTextNode, toastUndoBtn)
    const shell = el('div', 'sb-shell', null, el('div', 'sb-stack', null, header, listBanner, forge, filterRail, deck, inspector, sandbox, footNote), toastPill)
    pane.replaceChildren(shell)
    dialog?.addEventListener('settings-escape', e => {
      if (shown && menuOpen) { e.preventDefault(); closeSlashMenu(); sandboxInput.focus() }
    })

    ui = {
      shell, openForgeBtn, searchInput, clearSearchBtn, listBanner, listBannerText, listRetryBtn,
      forge, forgeSourceCard, forgeSourceTitle, forgeSourceHint, forgeFocusInput, forgeFocusMeta,
      runForgeBtn, forgeDraftBox, forgeDraftTag, forgeMeter, forgeFields, forgeNoticeNode, learnBtn, reforgeBtn,
      scopeBtns, scopeCnts, catChips, deck, emptyNode, emptyText, emptyResetBtn, emptyForgeBtn,
      inspector, inspBody, inspSigil, inspCmd, inspBadge, inspUses, inspOrigin, inspEditBtn, inspForgetBtn,
      inspCancelEdit, inspSaveEdit, inspViewActions, inspEditActions, inspStripLabel, inspStripCmd, inspStripHint,
      inspBodyLbl, inspMeter, inspBodyText, inspViewBody,
      inspForgetBar, inspForgetMsg, inspForgetCancel, inspForgetDo, inspEditBody, editFields, editMeter,
      sandbox, slashMenu, slashList, sandboxInput, composerStatusDot, composerStatusText,
      dispatchUserBubble, dispatchModelCard, dispatchFxBanner, copyExpandedBtn, dispatchExpandedBody, dispatchAppendixBox,
      toastPill, toastTextNode, toastUndoBtn, inspSigilKey: '',
    }
    syncLabels()
    return ui
  }

  function syncLabels() {
    if (!ui) return
    const loc = keyText('title') + '|' + catText('debug')
    if (loc === labelsLocale) return
    labelsLocale = loc
    catLower.clear()
    catLower.set('builtin', catText('builtin').toLowerCase())
    for (const c of SPELL_CATEGORIES) catLower.set(c, catText(c).toLowerCase())
    for (const fn of labels) fn()
  }

  function showToast(message: string, withUndo = false) {
    if (!ui) return
    const view = ui
    clearTimeout(toastTimer)
    toastHasUndo = withUndo && Boolean(pendingUndo)
    view.toastTextNode.textContent = message
    view.toastUndoBtn.hidden = !toastHasUndo
    view.toastPill.hidden = false
    toastTimer = setTimeout(() => { view.toastPill.hidden = true; toastHasUndo = false; view.toastUndoBtn.hidden = true }, withUndo ? 8000 : 2800)
  }

  async function copyText(text: string, okMsg: string) {
    if (!ui) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard')
      await navigator.clipboard.writeText(text)
      showToast(okMsg)
    } catch {
      try {
        const ta = el('textarea', 'sr-only', { readOnly: true, value: text })
        ui.shell.append(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        showToast(ok ? okMsg : keyText('insp.copyFailed'))
      } catch { showToast(keyText('insp.copyFailed')) }
    }
  }

  function applyCustomSpells(nextList: unknown) {
    customSpells = Array.isArray(nextList) ? nextList.filter(isRecord).map(indexCustom) : []
    rebuildMap()
    for (const id of cardCache.keys()) if (!allMap.has(id)) cardCache.delete(id)
    listLoaded = true
    listLoading = false
    listError = ''
    if (selectedId && !allMap.has(selectedId)) selectedId = customSpells[0]?.id || builtins[0].id
    const editingSpell = editingId ? allMap.get(editingId) : undefined
    if (editingId && (!editingSpell || editingSpell.builtin)) { editingId = null; editDraft = null; editError = '' }
    const forgetSpellItem = confirmForgetId ? allMap.get(confirmForgetId) : undefined
    if (confirmForgetId && (!forgetSpellItem || forgetSpellItem.builtin)) confirmForgetId = null
  }

  async function loadList(force = false) {
    if (!workspace.view()?.ready || (listLoading && !force)) return
    const seq = ++listSeq
    listLoading = true
    listError = ''
    renderListBanner()
    try {
      const data = await workspace.spells({ action: 'list' })
      if (seq !== listSeq || !shown) return
      dataVersion += 1
      applyCustomSpells(isRecord(data) ? data.spells : undefined)
      listError = ''
    } catch (error) {
      if (seq !== listSeq || !shown) return
      listError = errorMessage(error, keyText('loadFailed'))
    } finally {
      if (seq === listSeq) { listLoading = false; if (shown) renderAll() }
    }
  }

  function renderListBanner() {
    if (!ui) return
    const b = ui.listBanner
    if (listError) {
      b.hidden = false; b.className = 'sb-banner is-error'; b.setAttribute('role', 'alert')
      ui.listBannerText.textContent = listError; ui.listRetryBtn.hidden = false
    } else if (listLoading && !listLoaded) {
      b.hidden = false; b.className = 'sb-banner'; b.setAttribute('role', 'status')
      ui.listBannerText.textContent = keyText('loadingList'); ui.listRetryBtn.hidden = true
    } else b.hidden = true
  }

  function renderFilters() {
    if (!ui) return
    const bc = builtins.length
    const cc = customSpells.length
    ui.scopeCnts.all.textContent = String(bc + cc)
    ui.scopeCnts.custom.textContent = String(cc)
    ui.scopeCnts.builtin.textContent = String(bc)
    for (const k of ['all', 'builtin', 'custom'] as const) ui.scopeBtns[k].setAttribute('aria-selected', String(k === scope))
    const showCats = scope !== 'builtin' && presentCats.size > 0
    if (!showCats && category !== 'all') category = 'all'
    const activeCats: CategoryFilter[] = showCats ? ['all', ...SPELL_CATEGORIES.filter(c => presentCats.has(c))] : []
    if (category !== 'all' && !activeCats.includes(category)) category = 'all'
    ui.catChips.hidden = !showCats
    if (showCats) {
      reconcile(ui.catChips, activeCats.map(cat => {
        let btn = catBtnCache.get(cat)
        if (!btn) { btn = el('button', 'sb-cat-chip', { type: 'button', 'data-cat': cat }); catBtnCache.set(cat, btn) }
        const lbl = cat === 'all' ? keyText('cat.all') : catText(cat)
        if (btn.textContent !== lbl) btn.textContent = lbl
        btn.setAttribute('aria-pressed', String(cat === category))
        return btn
      }))
    }
    ui.clearSearchBtn.hidden = !search
  }

  function getCardEntry(sp: IndexedSpell): CardEntry {
    let entry = cardCache.get(sp.id)
    if (!entry) {
      const sigilBox = el('div', 'sb-sigil', { 'aria-hidden': 'true' })
      const cmd = element('span', '', 'sb-card-cmd')
      const badge = element('span', '', 'sb-pill')
      const newPill = el('span', 'sb-pill is-new', { hidden: true })
      const hint = element('p', '', 'sb-card-hint')
      const snippet = element('p', '', 'sb-card-snippet')
      const selectBtn = el('button', 'sb-card-select', { type: 'button', 'aria-pressed': 'false' },
        el('div', 'sb-card-head', null, sigilBox, el('div', 'sb-card-id', null, el('div', 'sb-card-cmd-row', null, cmd, badge, newPill))),
        hint, snippet)
      const meter = mkMeter(limits.maxChars, false)
      const tryBtn = mkBtn('', 'sb-card-try', 'play')
      const card = el('article', 'sb-card sb-tone', { 'data-spell-id': sp.id }, selectBtn, el('div', 'sb-card-foot', null, meter.wrap, tryBtn))
      entry = { card, selectBtn, sigilBox, cmd, badge, newPill, hint, snippet, meter, tryBtn, sig: '', sigilKey: '', badgeKey: '' }
      cardCache.set(sp.id, entry)
    }
    return entry
  }

  function updateCardEntry(entry: CardEntry, sp: IndexedSpell, selected: boolean, isNew: boolean) {
    const sig = `${sp.revision ?? ''}|${sp.cmd}|${sp.hint}|${sp.category}|${sp.charCount}|${isNew}|${labelsLocale}`
    if (entry.sig !== sig) {
      entry.sig = sig
      entry.card.dataset.cat = sp.builtin ? 'builtin' : sp.category
      entry.card.dataset.builtin = String(sp.builtin)
      if (entry.sigilKey !== sp.sigil) {
        entry.sigilKey = sp.sigil
        const icon = makeSigil(sp.sigil)
        entry.sigilBox.replaceChildren(icon)
      }
      entry.cmd.textContent = '/' + sp.cmd
      const badgeKey = (sp.builtin ? 'ro|' : sp.category + '|') + labelsLocale
      if (entry.badgeKey !== badgeKey) {
        entry.badgeKey = badgeKey
        entry.badge.className = 'sb-pill' + (sp.builtin ? ' is-readonly' : '')
        if (sp.builtin) {
          const lock = makeIcon('lock')
          entry.badge.replaceChildren(...(lock ? [lock] : []), document.createTextNode(catText('builtin')))
        } else entry.badge.textContent = catText(sp.category)
      }
      entry.newPill.hidden = !isNew
      if (isNew) entry.newPill.textContent = keyText('newBadge')
      entry.hint.textContent = sp.hint
      entry.snippet.textContent = sp.snippet
      entry.meter.bar.hidden = sp.builtin
      syncMeter(entry.meter, sp.builtin ? 0 : sp.charCount, limits.maxChars,
        sp.builtin ? t('spellbook.meterBuiltin', { count: sp.charCount }) : t('spellbook.meterCustom', { count: sp.charCount, max: limits.maxChars }),
        !sp.builtin && sp.charCount > limits.maxChars)
      setBtnText(entry.tryBtn, keyText('tryShort'))
      entry.tryBtn.title = keyText('tryTitle')
    }
    entry.card.classList.toggle('is-selected', selected)
    entry.selectBtn.setAttribute('aria-pressed', String(selected))
  }

  function selectCard(id: string) {
    if (!ui || !id || (selectedId === id && !editingId)) return
    const prevId = selectedId
    selectedId = id
    const clearedNew = newSpellId === id
    if (clearedNew) newSpellId = ''
    editingId = null; editDraft = null; editError = ''; confirmForgetId = null
    const prev = cardCache.get(prevId)
    if (prev) { prev.card.classList.remove('is-selected'); prev.selectBtn.setAttribute('aria-pressed', 'false') }
    const next = cardCache.get(id)
    if (next) {
      next.card.classList.add('is-selected'); next.selectBtn.setAttribute('aria-pressed', 'true')
      if (clearedNew) { next.newPill.hidden = true; next.sig = '' }
    }
    renderInspector()
  }

  function renderDeck() {
    if (!ui) return
    const q = searchLower
    const nodes: HTMLElement[] = []
    for (const sp of allSpells) {
      if (scope === 'builtin' && !sp.builtin) continue
      if (scope === 'custom' && sp.builtin) continue
      if (category !== 'all' && sp.category !== category) continue
      if (q && !sp.searchKey.includes(q) && !(catLower.get(sp.category) || '').includes(q)) continue
      const entry = getCardEntry(sp)
      updateCardEntry(entry, sp, sp.id === selectedId, Boolean(newSpellId && sp.id === newSpellId))
      nodes.push(entry.card)
    }
    if (!nodes.length) {
      const hasFilter = scope !== 'all' || category !== 'all' || search.trim() !== ''
      ui.emptyText.textContent = keyText(hasFilter ? 'emptyMatch' : 'emptyCustom')
      ui.emptyResetBtn.hidden = !hasFilter
      setBtnText(ui.emptyResetBtn, keyText('emptyReset'))
      setBtnText(ui.emptyForgeBtn, keyText('emptyForge'))
      reconcile(ui.deck, [ui.emptyNode])
      return
    }
    reconcile(ui.deck, nodes)
  }

  function syncEditLive() {
    if (!ui || !editDraft) return
    const len = countSpellChars(editDraft.body)
    ui.inspStripCmd.textContent = '/' + (normalizeCmdInput(editDraft.cmd) || 'cmd')
    ui.inspStripHint.textContent = editDraft.hint.trim() || keyText('field.hintPreviewFallback')
    syncMeter(ui.editMeter, len, limits.maxChars, t('spellbook.meterDetailCustom', { count: len, max: limits.maxChars }), len > limits.maxChars)
    ui.editFields.err.hidden = !editError
    ui.editFields.err.textContent = editError
  }

  function renderInspector() {
    if (!ui) return
    let sp = findSpell(selectedId)
    if (!sp) { sp = builtins[0] || customSpells[0] || null; selectedId = sp?.id || '' }
    if (!sp) { ui.inspector.hidden = true; return }
    const draft = !sp.builtin && editingId === sp.id ? editDraft : null
    const isEditing = draft !== null
    ui.inspector.hidden = false
    ui.inspector.dataset.spellId = sp.id
    ui.inspector.dataset.cat = sp.builtin ? 'builtin' : (draft ? draft.category : sp.category)
    const sigilKey = draft ? draft.category : sp.sigil
    if (ui.inspSigilKey !== sigilKey) { ui.inspSigilKey = sigilKey; ui.inspSigil.replaceChildren(makeSigil(sigilKey)) }
    ui.inspViewActions.hidden = isEditing
    ui.inspEditActions.hidden = !isEditing
    ui.inspViewBody.hidden = isEditing
    if (isEditing) { if (!ui.inspEditBody.parentNode) ui.inspBody.append(ui.inspEditBody); ui.inspEditBody.hidden = false }
    else ui.inspEditBody.remove()
    ui.inspOrigin.textContent = keyText(sp.builtin ? 'insp.originBuiltin' : 'insp.originCustom')
    if (draft) {
      ui.inspCmd.textContent = t('spellbook.insp.editTitle', { cmd: sp.cmd })
      ui.inspBadge.className = 'sb-pill'
      ui.inspBadge.textContent = keyText('insp.syncTag')
      ui.inspUses.hidden = true
      ui.inspForgetBar.remove()
      ui.inspStripLabel.textContent = keyText('insp.menuPreviewEdit')
      ui.inspCancelEdit.disabled = ui.inspSaveEdit.disabled = editSaving
      setBtnText(ui.inspSaveEdit, keyText(editSaving ? 'insp.saving' : 'insp.save'))
      ui.editFields.setValues(draft)
      syncEditLive()
      return
    }
    ui.inspCmd.textContent = '/' + sp.cmd
    ui.inspBadge.className = 'sb-pill' + (sp.builtin ? ' is-readonly' : '')
    if (sp.builtin) {
      const lock = makeIcon('lock')
      ui.inspBadge.replaceChildren(...(lock ? [lock] : []), document.createTextNode(catText('builtin')))
    } else ui.inspBadge.textContent = catText(sp.category)
    const hasUses = !sp.builtin && typeof sp.uses === 'number' && Number.isSafeInteger(sp.uses)
    ui.inspUses.hidden = !hasUses
    if (hasUses && sp.uses !== undefined) ui.inspUses.textContent = t('spellbook.insp.uses', { count: sp.uses })
    // Built-in cards must not expose edit/forget buttons in the DOM.
    if (sp.builtin) { ui.inspEditBtn.remove(); ui.inspForgetBtn.remove() }
    else { if (!ui.inspEditBtn.parentNode) ui.inspViewActions.append(ui.inspEditBtn, ui.inspForgetBtn); ui.inspForgetBtn.disabled = forgettingId === sp.id }
    ui.inspStripLabel.textContent = keyText('insp.menuPreview')
    ui.inspStripCmd.textContent = '/' + sp.cmd
    ui.inspStripHint.textContent = sp.hint
    ui.inspBodyLbl.textContent = keyText(sp.builtin ? 'insp.bodyLabelBuiltin' : 'insp.bodyLabelCustom')
    ui.inspMeter.bar.hidden = sp.builtin
    syncMeter(ui.inspMeter, sp.builtin ? 0 : sp.charCount, limits.maxChars,
      sp.builtin ? t('spellbook.meterDetailBuiltin', { count: sp.charCount }) : t('spellbook.meterDetailCustom', { count: sp.charCount, max: limits.maxChars }),
      !sp.builtin && sp.charCount > limits.maxChars)
    ui.inspBodyText.textContent = sp.body
    const showConfirm = !sp.builtin && confirmForgetId === sp.id
    if (showConfirm) {
      if (!ui.inspForgetBar.parentNode) ui.inspBody.append(ui.inspForgetBar)
      ui.inspForgetBar.hidden = false
      ui.inspForgetMsg.textContent = t('spellbook.insp.forgetConfirm', { cmd: sp.cmd })
      setBtnText(ui.inspForgetDo, keyText(forgettingId === sp.id ? 'insp.forgetting' : 'insp.forgetDo'))
      ui.inspForgetCancel.disabled = ui.inspForgetDo.disabled = forgettingId === sp.id
    } else ui.inspForgetBar.remove()
  }

  async function saveEditedSpell(sp: IndexedSpell) {
    if (editSaving || !editDraft || !ui) return
    const check = validateSpellDraft(editDraft, limits, customSpells, sp.id)
    if (!check.ok) { editError = check.message; syncEditLive(); ui.editFields.focusField(check.field); return }
    editSaving = true; editError = ''; renderInspector()
    try {
      const data = await workspace.spells({ action: 'save', spell: check.spell, id: sp.id, revision: sp.revision })
      listSeq += 1; dataVersion += 1; applyCustomSpells(isRecord(data) ? data.spells : undefined)
      editingId = null; editDraft = null; editError = ''
      const updated = findSpell(sp.id)
      if (updated && previewState.kind === 'spell' && previewState.spell.id === sp.id) {
        previewState = { ...previewState, spell: updated }
      }
      if (shown) { renderAll(); showToast(t('spellbook.insp.updatedToast', { cmd: check.spell.cmd })) }
    } catch (error) { editError = errorMessage(error, keyText('forge.saveFailed')) }
    finally { editSaving = false; if (shown) renderInspector() }
  }

  async function forgetSpell(sp: IndexedSpell) {
    if (forgettingId) return
    forgettingId = sp.id
    renderInspector()
    try {
      const data = await workspace.spells({ action: 'forget', id: sp.id, revision: sp.revision })
      listSeq += 1; dataVersion += 1
      pendingUndo = readUndo(data)
      confirmForgetId = null; editingId = null; editDraft = null
      applyCustomSpells(isRecord(data) ? data.spells : undefined)
      if (previewState.kind === 'spell' && previewState.spell.id === sp.id) previewState = IDLE_PREVIEW
      if (shown) { renderAll(); showToast(t('spellbook.insp.forgottenToast', { cmd: sp.cmd }), Boolean(pendingUndo)) }
    } catch (error) { if (shown) showToast(errorMessage(error, keyText('insp.forgetFailed'))) }
    finally { forgettingId = null; if (shown) renderInspector() }
  }

  async function restoreForgotten() {
    if (restoring || !pendingUndo || !ui) return
    const target = pendingUndo
    restoring = true
    ui.toastUndoBtn.disabled = true
    try {
      const data = await workspace.spells({ action: 'restore', id: target.id, revision: target.revision })
      listSeq += 1; dataVersion += 1; pendingUndo = null
      applyCustomSpells(isRecord(data) ? data.spells : undefined)
      selectedId = target.id
      if (shown) { renderAll(); showToast(t('spellbook.insp.restoredToast', { cmd: findSpell(target.id)?.cmd || '' })) }
    } catch (error) { if (shown) showToast(errorMessage(error, keyText('insp.restoreFailed'))) }
    finally { restoring = false; if (ui) ui.toastUndoBtn.disabled = false }
  }

  function syncForgeSource(): boolean {
    if (!ui) return false
    const thread = currentThread()
    const ok = hasThreadHistory(thread)
    ui.forgeSourceCard.classList.toggle('is-warn', !ok)
    ui.forgeSourceTitle.textContent = ok
      ? t('spellbook.forge.sourceCurrent', { title: thread?.title || keyText('forge.sourceUntitled') })
      : keyText('forge.sourceNoHistory')
    ui.forgeSourceHint.textContent = keyText('forge.sourceHint')
    return ok
  }

  function syncForgeMeta() {
    if (!ui) return
    const focusLen = countSpellChars(forgeFocus)
    const focusOver = focusLen > limits.maxFocusChars
    ui.forgeFocusMeta.textContent = t('spellbook.forge.focusCount', { count: focusLen, max: limits.maxFocusChars })
    ui.forgeFocusMeta.classList.toggle('is-over', focusOver)
    ui.forgeFocusInput.toggleAttribute('aria-invalid', focusOver)
    const bodyLen = countSpellChars(forgeDraft.body)
    syncMeter(ui.forgeMeter, bodyLen, limits.maxChars, t('spellbook.meterDetailCustom', { count: bodyLen, max: limits.maxChars }), bodyLen > limits.maxChars)
    ui.forgeDraftBox?.classList.toggle('is-forging', forging)
    ui.forgeDraftTag.classList.toggle('is-busy', forging)
    ui.forgeDraftTag.textContent = keyText(forging ? 'forge.draftTagForging' : forgeHasCandidate ? 'forge.draftTagReady' : 'forge.draftTag')
    const ok = syncForgeSource()
    setBtnText(ui.runForgeBtn, keyText(forging ? 'forge.extracting' : 'forge.extract'))
    ui.runForgeBtn.disabled = ui.reforgeBtn.disabled = forging || forgeSaving || !ok || focusOver
    setBtnText(ui.learnBtn, keyText(forgeSaving ? 'forge.learning' : 'forge.learn'))
    ui.learnBtn.disabled = forging || forgeSaving
    ui.forgeNoticeNode.hidden = !forgeNotice
    ui.forgeNoticeNode.textContent = forgeNotice
    ui.forgeFields.err.hidden = !forgeError
    ui.forgeFields.err.textContent = forgeError
  }

  function applyForgeInputs() { if (ui) { ui.forgeFocusInput.value = forgeFocus; ui.forgeFields.setValues(forgeDraft); syncForgeMeta() } }
  function resetForgeDraft() {
    forgeDraft = { cmd: '', hint: '', body: '', category: 'spark' }
    forgeFocus = ''; forgeHasCandidate = false; forgeLastCandidateBody = ''; forgeNotice = forgeError = ''
    applyForgeInputs()
  }

  function openForge(focus = ''): boolean {
    const view = ensureMounted()
    forgeOpen = true
    view.forge.hidden = false
    view.openForgeBtn.setAttribute('aria-expanded', 'true')
    if (focus) forgeFocus = focus
    forgeNotice = forgeError = ''
    applyForgeInputs()
    view.forge.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    view.forgeFocusInput.focus()
    return true
  }

  function closeForge() {
    forgeSeq += 1; forging = forgeSaving = false; forgeOpen = false
    if (ui) { ui.forge.hidden = true; ui.openForgeBtn.setAttribute('aria-expanded', 'false'); syncForgeMeta() }
  }

  async function requestForge(isReforge: boolean) {
    const thread = currentThread()
    if (!thread?.id || !hasThreadHistory(thread)) { forgeNotice = forgeError = ''; syncForgeMeta(); return }
    const focus = forgeFocus.trim()
    const focusLen = countSpellChars(focus)
    if (focusLen > limits.maxFocusChars) {
      forgeError = t('spellbook.forge.focusTooLong', { max: limits.maxFocusChars, count: focusLen })
      syncForgeMeta()
      return
    }
    const originThreadId = thread.id
    const seq = ++forgeSeq
    const payload: Record<string, unknown> = { action: 'forge', threadId: originThreadId, focus }
    if (isReforge) {
      const prev = forgeDraft.body.trim() || forgeLastCandidateBody.trim()
      if (prev && countSpellChars(prev) <= limits.maxChars) payload.previous = prev
    }
    forging = true; forgeSaving = false; forgeError = forgeNotice = ''; syncForgeMeta()
    try {
      const data = await workspace.spells(payload)
      if (seq !== forgeSeq || !shown || !forgeOpen) return
      if (currentThreadId() !== originThreadId) { forgeNotice = keyText('forge.sourceSwitched'); return }
      const c = isRecord(data) && isRecord(data.candidate) ? data.candidate : null
      if (!c || !String(c.body ?? '').trim()) { forgeError = keyText('forge.emptyCandidate'); return }
      forgeDraft = {
        cmd: normalizeCmdInput(c.cmd),
        hint: String(c.hint ?? '').trim(),
        body: String(c.body ?? '').trim(),
        category: normalizeCategory(c.category),
      }
      forgeLastCandidateBody = forgeDraft.body
      forgeHasCandidate = true
      applyForgeInputs()
    } catch (error) {
      if (seq !== forgeSeq || !shown || !forgeOpen) return
      if (currentThreadId() !== originThreadId) { forgeNotice = keyText('forge.sourceSwitched'); return }
      forgeError = errorMessage(error, keyText('forge.failed'))
    } finally { if (seq === forgeSeq) { forging = false; syncForgeMeta() } }
  }

  async function saveForgeDraft() {
    if (forging || forgeSaving || !ui) return
    if (customSpells.length >= limits.maxEntries) {
      forgeError = t('spellbook.limitReached', { max: limits.maxEntries })
      syncForgeMeta()
      return
    }
    const check = validateSpellDraft(forgeDraft, limits, customSpells)
    if (!check.ok) { forgeError = check.message; syncForgeMeta(); ui.forgeFields.focusField(check.field); return }
    const saveSeq = forgeSeq
    const originThreadId = currentThreadId()
    const saveDataVersion = dataVersion
    const isCurrent = () => saveSeq === forgeSeq && shown && forgeOpen && currentThreadId() === originThreadId
    forgeSaving = true; forgeError = ''; syncForgeMeta()
    try {
      const data = await workspace.spells({ action: 'save', spell: check.spell })
      const current = isCurrent()
      let applied = false
      if (current || saveDataVersion === dataVersion) {
        listSeq += 1; dataVersion += 1; applyCustomSpells(isRecord(data) ? data.spells : undefined)
        applied = true
      }
      if (!current) {
        // Stale save may refresh the list when no newer data landed, never disrupt B's draft or forge state.
        if (shown && applied) {
          renderListBanner(); renderFilters(); renderDeck(); renderInspector()
          if (menuOpen) renderSlashMenu()
          syncComposerStatus(); renderDispatch()
        }
        return
      }
      const created = findByCmd(check.spell.cmd) || customSpells[0]
      scope = category = 'all'
      search = searchLower = ui.searchInput.value = ''
      if (created) { selectedId = created.id; newSpellId = created.id }
      resetForgeDraft(); closeForge(); renderAll()
      if (created) { previewState = { kind: 'spell', spell: created, appendix: '', raw: '/' + created.cmd }; renderDispatch() }
      showToast(t('spellbook.forge.savedToast', { cmd: check.spell.cmd }))
    } catch (error) {
      if (!isCurrent()) return
      forgeError = errorMessage(error, keyText('forge.saveFailed'))
      syncForgeMeta()
    } finally { if (saveSeq === forgeSeq) { forgeSaving = false; syncForgeMeta() } }
  }

  function slashCandidates(query: string): MenuCandidate[] {
    const q = query.toLowerCase()
    const rows: MenuCandidate[] = []
    for (const sp of allSpells) {
      if (q && !sp.menuKey.includes(q)) continue
      const kind: MenuCandidate['kind'] = sp.builtin ? (sp.id === 'poteto' ? 'poteto' : 'bloodlust') : 'spell'
      rows.push({ cmd: sp.cmd, hint: sp.hint, kind, spellId: sp.id, isNew: Boolean(newSpellId && sp.id === newSpellId) })
    }
    const actions: readonly (readonly [string, 'forge' | 'action', string])[] = [
      ['spell', 'forge', 'sandbox.actionSpell'],
      ['compact', 'action', 'sandbox.actionCompact'],
      ['new', 'action', 'sandbox.actionNew'],
    ]
    for (const [cmd, kind, key] of actions) {
      if (customCmdSet.has(cmd)) continue
      const hint = keyText(key)
      if (!q || cmd.includes(q) || hint.toLowerCase().includes(q)) rows.push({ cmd, kind, hint })
    }
    return rows
  }

  const closeSlashMenu = () => {
    menuOpen = false; menuItems = []; menuToken = null
    if (ui) { ui.slashMenu.hidden = true; ui.sandboxInput.removeAttribute('aria-activedescendant') }
  }

  function updateSlashMenu(forceOpen = false) {
    if (!ui) return
    const pos = ui.sandboxInput.selectionStart ?? ui.sandboxInput.value.length
    const match = /^\s*\/([^\s]*)$/.exec(ui.sandboxInput.value.slice(0, pos))
    if (match) {
      menuItems = slashCandidates(match[1])
      menuToken = { start: pos - match[1].length - 1, end: pos }
      menuSelected = 0
      menuOpen = menuItems.length > 0
    } else if (forceOpen) {
      menuItems = slashCandidates('')
      menuToken = { start: pos, end: pos }
      menuSelected = 0
      menuOpen = menuItems.length > 0
    } else { closeSlashMenu(); syncComposerStatus(); return }
    renderSlashMenu()
    syncComposerStatus()
  }

  function renderSlashMenu() {
    if (!ui || !menuOpen || !menuItems.length) {
      if (ui) { ui.slashMenu.hidden = true; ui.sandboxInput.removeAttribute('aria-activedescendant') }
      return
    }
    ui.slashMenu.hidden = false
    const nodes = menuItems.map((item, idx) => {
      const key = item.kind + ':' + (item.spellId || item.cmd)
      let row = menuOptCache.get(key)
      if (!row) {
        const cls = item.kind === 'poteto' ? ' is-poteto' : item.kind === 'bloodlust' ? ' is-bloodlust' : item.kind === 'forge' || item.kind === 'action' ? ' is-action' : ''
        const btn = el('button', 'sb-slash-opt' + cls, { type: 'button', tabIndex: -1, role: 'option' })
        const cmdEl = element('span', '/' + item.cmd, 'sb-slash-cmd')
        const hintEl = element('span', '', 'sb-slash-hint')
        const newEl = el('span', 'sb-pill is-new', { hidden: true })
        btn.append(cmdEl, hintEl, newEl)
        let tagEl: HTMLSpanElement | null = null
        let tagText: Text | null = null
        if (item.kind === 'poteto' || item.kind === 'bloodlust') {
          tagText = document.createTextNode('')
          tagEl = el('span', 'sb-pill is-readonly', null, makeIcon('lock'), tagText)
          btn.append(tagEl)
        } else if (item.kind === 'forge' || item.kind === 'action') {
          const tag = el('span', 'sb-pill is-forge')
          tagEl = tag
          btn.append(tag)
        }
        row = { btn, cmdEl, hintEl, newEl, tagEl, tagText, sig: '' }
        menuOptCache.set(key, row)
      }
      row.btn.id = 'sb-opt-' + idx
      row.btn.dataset.idx = String(idx)
      row.btn.setAttribute('aria-selected', String(idx === menuSelected))
      const sig = item.cmd + '|' + item.hint + '|' + Boolean(item.isNew) + '|' + labelsLocale
      if (row.sig !== sig) {
        row.sig = sig
        row.cmdEl.textContent = '/' + item.cmd
        row.hintEl.textContent = item.hint
        row.newEl.hidden = !item.isNew
        if (item.isNew) row.newEl.textContent = keyText('newBadge')
        if ((item.kind === 'poteto' || item.kind === 'bloodlust') && row.tagText) row.tagText.nodeValue = keyText('readonly')
        else if (item.kind === 'forge' && row.tagEl) row.tagEl.textContent = keyText('sandbox.actionTagForge')
        else if (item.kind === 'action' && row.tagEl) row.tagEl.textContent = keyText('sandbox.actionTagNative')
      }
      return row.btn
    })
    reconcile(ui.slashList, nodes)
    // Skip forced scrollIntoView during typing so WKWebView never flushes layout synchronously.
    highlightMenuOption(false)
    if (menuSelected === 0) ui.slashList.scrollTop = 0
  }

  function highlightMenuOption(scroll: boolean) {
    if (!ui) return
    const rows = ui.slashList.children
    for (let i = 0; i < rows.length; i++) rows[i].setAttribute('aria-selected', String(i === menuSelected))
    const active = rows[menuSelected]
    if (active) { ui.sandboxInput.setAttribute('aria-activedescendant', active.id); if (scroll) active.scrollIntoView({ block: 'nearest' }) }
  }

  function chooseMenuIndex(index: number) {
    if (!ui) return
    const item = menuItems[index]
    const token = menuToken
    if (!item || !token) return
    const val = ui.sandboxInput.value
    const rep = '/' + item.cmd + ' '
    ui.sandboxInput.value = val.slice(0, token.start) + rep + val.slice(token.end)
    const caret = token.start + rep.length
    ui.sandboxInput.focus()
    ui.sandboxInput.setSelectionRange(caret, caret)
    closeSlashMenu(); syncComposerStatus(); updatePreviewFromInput()
  }

  function syncComposerStatus() {
    if (!ui) return
    const parsed = parseSpellCommand(ui.sandboxInput.value)
    ui.composerStatusDot.className = 'sb-status-dot'
    if (!parsed) { ui.composerStatusText.textContent = keyText('sandbox.statusIdle'); return }
    const matched = findByCmd(parsed.cmd)
    if (matched) {
      ui.composerStatusDot.classList.add(matched.builtin ? 'is-' + matched.id : 'is-spell')
      ui.composerStatusText.textContent = t('spellbook.sandbox.' + (parsed.appendix ? 'statusMatchedAppendix' : 'statusMatchedHint'), { cmd: matched.cmd })
    } else if (parsed.cmd === 'spell') {
      ui.composerStatusDot.classList.add('is-forge')
      ui.composerStatusText.textContent = keyText(parsed.appendix ? 'sandbox.statusSpellFocus' : 'sandbox.statusSpellEmpty')
    } else if (parsed.cmd === 'compact' || parsed.cmd === 'new') {
      ui.composerStatusDot.classList.add('is-forge')
      ui.composerStatusText.textContent = t('spellbook.sandbox.statusNative', { cmd: parsed.cmd })
    } else ui.composerStatusText.textContent = t('spellbook.sandbox.statusUnknown', { cmd: parsed.cmd })
  }

  function updatePreviewFromInput() {
    if (!ui) return
    const raw = ui.sandboxInput.value
    if (!raw.trim()) previewState = IDLE_PREVIEW
    else {
      const parsed = parseSpellCommand(raw)
      const matched = parsed ? findByCmd(parsed.cmd) : null
      if (matched && parsed) previewState = { kind: 'spell', spell: matched, appendix: parsed.appendix, raw }
      else if (parsed && (parsed.cmd === 'compact' || parsed.cmd === 'new')) {
        previewState = { kind: 'native', cmd: parsed.cmd, spell: null, appendix: '', raw }
      } else if (parsed && parsed.cmd === 'spell') {
        previewState = { kind: 'forge', spell: null, appendix: parsed.appendix, raw }
      } else previewState = { kind: 'raw', spell: null, appendix: '', raw }
    }
    renderDispatch()
  }

  function runSandboxPreview() {
    if (!ui) return
    const raw = ui.sandboxInput.value
    if (!raw.trim()) { ui.sandboxInput.focus(); updateSlashMenu(true); return }
    closeSlashMenu()
    const parsed = parseSpellCommand(raw)
    if (parsed && !findByCmd(parsed.cmd) && parsed.cmd === 'spell') { forgeFocus = parsed.appendix; openForge(parsed.appendix); return }
    updatePreviewFromInput()
  }

  const expandedCopyText = (): string =>
    previewState.kind === 'spell' ? expandSpellForPreview(previewState.spell, previewState.appendix)
      : previewState.kind === 'raw' ? previewState.raw : ''

  function renderDispatch() {
    if (!ui) return
    ui.dispatchModelCard.className = 'sb-dispatch-card'
    ui.dispatchFxBanner.hidden = ui.dispatchAppendixBox.hidden = true
    ui.copyExpandedBtn.disabled = !expandedCopyText()
    if (previewState.kind === 'spell') {
      const sp = previewState.spell
      const cmdTok = '/' + sp.cmd
      const rawTrim = previewState.raw.trimStart()
      const rest = rawTrim.startsWith(cmdTok) ? rawTrim.slice(cmdTok.length).trimEnd() : (previewState.appendix ? ' ' + previewState.appendix : '')
      ui.dispatchUserBubble.replaceChildren(element('span', cmdTok, 'sb-dispatch-bubble-cmd'), ...(rest ? [document.createTextNode(rest)] : []))
      const note = previewState.appendix.trimEnd()
      ui.dispatchExpandedBody.textContent = sp.builtin ? sp.body : guardSpellBody(sp.body.trim())
      if (note.trim()) {
        ui.dispatchAppendixBox.textContent = keyText(sp.id === 'poteto' ? 'sandbox.appendixPoteto' : sp.id === 'bloodlust' ? 'sandbox.appendixBloodlust' : 'sandbox.appendixSpell') + note
        ui.dispatchAppendixBox.hidden = false
      }
      const [cls, fxCls, fxKey] = sp.id === 'poteto' ? ['is-poteto', 'is-pt', 'sandbox.tagPoteto']
        : sp.id === 'bloodlust' ? ['is-bloodlust', 'is-bl', 'sandbox.tagBloodlust'] : ['', 'is-ok', 'sandbox.tagMint']
      if (cls) ui.dispatchModelCard.classList.add(cls)
      ui.dispatchFxBanner.className = 'sb-fx-banner ' + fxCls
      ui.dispatchFxBanner.textContent = keyText(fxKey)
      ui.dispatchFxBanner.hidden = false
      return
    }
    switch (previewState.kind) {
      case 'native':
        ui.dispatchUserBubble.textContent = previewState.raw
        ui.dispatchExpandedBody.textContent = keyText(previewState.cmd === 'compact' ? 'sandbox.nativeCompact' : 'sandbox.nativeNew')
        break
      case 'forge':
        ui.dispatchUserBubble.textContent = previewState.raw
        ui.dispatchExpandedBody.textContent = keyText(previewState.appendix ? 'sandbox.statusSpellFocus' : 'sandbox.statusSpellEmpty')
        break
      case 'raw':
        ui.dispatchUserBubble.textContent = previewState.raw
        ui.dispatchExpandedBody.textContent = keyText('sandbox.plainExpanded')
        break
      case 'idle':
        ui.dispatchUserBubble.textContent = keyText('sandbox.emptyBubble')
        ui.dispatchExpandedBody.textContent = keyText('sandbox.emptyExpanded')
        break
    }
  }

  function loadIntoSandbox(id: string) {
    const sp = findSpell(id)
    if (!sp || !ui) return
    ui.sandboxInput.value = '/' + sp.cmd + ' '
    closeSlashMenu(); syncComposerStatus()
    previewState = { kind: 'spell', spell: sp, appendix: '', raw: '/' + sp.cmd }
    renderDispatch()
    ui.sandbox.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    setCaretEnd(ui.sandboxInput)
    showToast(t('spellbook.sandbox.hintLoaded', { cmd: sp.cmd }))
  }

  function renderAll() {
    if (!ui) return
    syncLabels(); renderListBanner(); renderFilters(); renderDeck(); renderInspector()
    if (forgeOpen) syncForgeMeta()
    if (menuOpen) renderSlashMenu()
    syncComposerStatus(); renderDispatch()
  }

  onLocaleChange(() => {
    if (!ui) return
    renderAll()
    if (toastHasUndo && !ui.toastPill.hidden) setBtnText(ui.toastUndoBtn, keyText('insp.undo'))
  })

  function show(next: boolean) {
    shown = Boolean(next)
    if (shown) {
      ensureMounted(); renderAll()
      // Manual settings entry only loads the saved list; never auto-triggers model forge.
      void loadList(true)
    } else {
      listSeq += 1; forgeSeq += 1; forging = forgeSaving = false; closeSlashMenu(); clearTimeout(toastTimer)
      if (ui) { ui.toastPill.hidden = true; if (forgeOpen) syncForgeMeta() }
    }
  }

  function sync(view: { readonly thread?: ThreadLike | null } | null | undefined) {
    const nextThreadId = view?.thread?.id || ''
    if (nextThreadId !== lastThreadId) {
      lastThreadId = nextThreadId
      // A hidden draft can also supply "previous" on the next reforge.
      const interrupted = forging
      forgeSeq += 1; forging = forgeSaving = false; resetForgeDraft()
      if (interrupted && forgeOpen && ui) { forgeNotice = keyText('forge.sourceSwitched'); syncForgeMeta() }
    } else if (forgeOpen && ui && isOpen()) syncForgeSource()
  }

  return { show, sync, dispose() { show(false) } }
}
