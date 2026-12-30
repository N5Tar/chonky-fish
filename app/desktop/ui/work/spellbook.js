import { onLocaleChange, t } from '../i18n.js'
import { element } from './elements.js'
import {
  SPELL_CATEGORIES, countSpellChars, expandSpellForPreview, getBuiltinSpells, getSpellLimits,
  guardSpellBody, makeHeroArt, makeIcon, makeSigil, normalizeCategory, normalizeCmdInput,
  parseSpellCommand, validateSpellDraft,
} from './spellbook-rules.js'

const catText = cat => t('spellbook.cat.' + (SPELL_CATEGORIES.includes(cat) || cat === 'builtin' ? cat : 'spark'))
const keyText = name => t('spellbook.' + name)
const hasThreadHistory = thread => Boolean(thread?.id && !thread.isDraft &&
  (thread.historyTruncated || !Array.isArray(thread.messages) || thread.messages.length))
const setCaretEnd = input => { const end = input.value.length; input.focus(); input.setSelectionRange(end, end) }

function el(tag, cls, attrs, ...kids) {
  const node = element(tag, '', cls || '')
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k]
      if (v === undefined || v === null || v === false) continue
      if (k === 'text') node.textContent = v
      else if (k === 'on') for (const ev in v) node.addEventListener(ev, v[ev])
      else if (k in node && k !== 'list' && k !== 'role' && !k.includes('-')) node[k] = v
      else node.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const kid of kids) if (kid) node.append(kid)
  return node
}

function mkBtn(label, cls, icon, onClick, attrs) {
  const span = label === null || label === undefined ? null : element('span', label)
  const btn = el('button', cls, { type: 'button', on: onClick ? { click: onClick } : undefined, ...attrs }, icon && makeIcon(icon), span)
  return span ? Object.assign(btn, { _lbl: span }) : btn
}
const setBtnText = (btn, text) => { if ((btn._lbl || btn).textContent !== text) (btn._lbl || btn).textContent = text }

function mkMeter(max, wide) {
  const bar = el('progress', 'sb-meter' + (wide ? ' is-wide' : ''), { max: Math.max(1, max), value: 0 })
  const text = element('span', '', 'sb-meter-text')
  return { wrap: el('div', 'sb-meter-inline', null, bar, text), bar, text }
}

function syncMeter(meter, len, max, label, over) {
  const clamped = Math.min(Math.max(0, len), max)
  if (meter.bar.value !== clamped) meter.bar.value = clamped
  meter.bar.classList.toggle('is-over', over)
  meter.bar.classList.toggle('is-warn', !over && len > Math.floor(max * 0.83))
  if (meter.text.textContent !== label) meter.text.textContent = label
  meter.text.classList.toggle('is-over', over)
}

function indexSpell(sp, builtin) {
  const cmd = String(sp.cmd || ''), hint = String(sp.hint || ''), body = String(sp.body || '')
  const cat = builtin ? 'builtin' : normalizeCategory(sp.category)
  return {
    id: sp.id, cmd, hint, body, category: cat, sigil: builtin ? sp.sigil : cat,
    builtin, expand: sp.expand, revision: sp.revision,
    ...(builtin ? {} : { uses: Number.isSafeInteger(sp.uses) ? sp.uses : 0 }),
    charCount: countSpellChars(body),
    snippet: body.replace(/\n+/g, ' '),
    searchKey: (cmd + '\n' + hint + '\n' + body).toLowerCase(),
    menuKey: (cmd + '\n' + hint).toLowerCase(),
  }
}

function reconcile(parent, nodes) {
  let cur = parent.firstChild
  for (let i = 0; i < nodes.length; i++) {
    const next = nodes[i]
    if (cur === next) cur = cur.nextSibling
    else parent.insertBefore(next, cur)
  }
  while (cur) { const drop = cur; cur = cur.nextSibling; drop.remove() }
}

export function mountSpellbook(pane, workspace, { dialog, isOpen }) {
  const limits = getSpellLimits()
  const builtins = getBuiltinSpells().map(s => indexSpell(s, true))
  let customSpells = [], shown = false, labelsLocale = ''
  let listLoading = false, listLoaded = false, listError = '', listSeq = 0, dataVersion = 0
  let scope = 'all', category = 'all', search = '', searchLower = ''
  let selectedId = builtins[0].id, newSpellId = ''
  let editingId = null, editDraft = null, editError = '', editSaving = false
  let confirmForgetId = null, forgettingId = null, pendingUndo = null, restoring = false
  let forgeOpen = false, forgeSeq = 0, forgeFocus = ''
  let forgeDraft = { cmd: '', hint: '', body: '', category: 'spark' }
  let forgeHasCandidate = false, forgeLastCandidateBody = '', forging = false, forgeSaving = false, forgeError = '', forgeNotice = ''
  let menuOpen = false, menuSelected = 0, menuItems = [], menuToken = null
  let previewState = { kind: 'idle', spell: null, appendix: '', raw: '' }
  let toastTimer = null, toastHasUndo = false, lastThreadId = workspace.view()?.thread?.id || ''

  const allMap = new Map()
  const cardCache = new Map()
  const catBtnCache = new Map()
  const menuOptCache = new Map()
  const labels = []
  let ui = null

  const reg = fn => { labels.push(fn) }
  const tr = (node, key, attr, vars) => reg(() => {
    const text = keyText(key)
    const val = vars ? t('spellbook.' + key, vars) : text
    if (attr) node.setAttribute(attr, val)
    else if (node._lbl) setBtnText(node, val)
    else node.textContent = val
  })
  const rebuildMap = () => {
    allMap.clear()
    for (const s of builtins) allMap.set(s.id, s)
    for (const s of customSpells) allMap.set(s.id, s)
  }
  rebuildMap()
  const findSpell = id => allMap.get(id) || null
  const findByCmd = cmd => builtins.find(s => s.cmd === cmd) || customSpells.find(s => s.cmd === cmd) || null
  const currentThread = () => workspace.view()?.thread || null
  const currentThreadId = () => currentThread()?.id || ''
  const customCmds = () => new Set(customSpells.map(s => s.cmd))

  function mkCatPicker(onPick) {
    const btns = {}
    const row = el('div', 'sb-cat-picker', {
      role: 'group',
      on: { click: e => { const b = e.target.closest('[data-cat]'); if (b) onPick(b.dataset.cat) } },
    }, ...SPELL_CATEGORIES.map(cat => {
      const lbl = document.createTextNode('')
      const btn = el('button', 'sb-cat-opt sb-tone', { type: 'button', 'data-cat': cat, 'aria-pressed': 'false' },
        el('span', 'sb-cat-dot', { 'aria-hidden': 'true' }), lbl)
      btns[cat] = { btn, lbl }
      return btn
    }))
    reg(() => {
      row.setAttribute('aria-label', keyText('field.category'))
      for (const c of SPELL_CATEGORIES) btns[c].lbl.nodeValue = catText(c)
    })
    return {
      row,
      sync(sel) { for (const c of SPELL_CATEGORIES) btns[c].btn.setAttribute('aria-pressed', String(c === sel)) },
    }
  }

  function mkSpellFields(prefix, hintKey, bodyLabelFn, onInput, onCat) {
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
    const clearInv = () => { for (const n of [cmd, hint, body]) n.removeAttribute('aria-invalid') }
    const handle = () => { clearInv(); onInput() }
    for (const n of [cmd, hint, body]) n.addEventListener('input', handle)
    const row2 = el('div', 'sb-field-row', null,
      el('div', null, null, cmdLbl, el('div', 'sb-slug-wrap', null, element('span', '/', 'sb-slug-slash'), cmd)),
      el('div', null, null, hintLbl, hint),
    )
    return {
      cmd, hint, body, bodyLbl, catLbl, cat, err, row2, clearInv,
      setValues(d) { cmd.value = d.cmd; hint.value = d.hint; body.value = d.body; cat.sync(d.category); clearInv() },
      focusField(field) { const n = field === 'cmd' ? cmd : field === 'hint' ? hint : body; n.setAttribute('aria-invalid', 'true'); n.focus() },
    }
  }

  function ensureMounted() {
    if (ui) return ui
    const kickerText = element('span'), heroTitle = el('h1', 'sb-hero-title'), heroLead = el('p', 'sb-hero-lead')
    tr(kickerText, 'kicker'); tr(heroTitle, 'title'); tr(heroLead, 'lead')
    const statVals = ['0', '0', '0'].map((v, i) => el('span', 'sb-stat-val' + (i ? '' : ' is-mint'), { text: v }))
    const statKeys = ['statTotal', 'statCustom', 'statBuiltin']
    const heroStats = el('div', 'sb-hero-stats', null, ...statVals.map((v, i) => {
      const lbl = element('span', '', 'sb-stat-label'); tr(lbl, statKeys[i])
      return el('div', 'sb-stat-chip', null, v, lbl)
    }))
    tr(heroStats, 'statsLabel', 'aria-label')
    const openForgeBtn = mkBtn('', 'sb-btn-forge', 'sparkBtn', () => (forgeOpen ? closeForge() : openForge('', false)), { 'aria-expanded': 'false', 'aria-controls': 'sbForgeStudio' })
    tr(openForgeBtn, 'forgeBtn'); openForgeBtn.append(element('code', '/spell'))
    const searchInput = el('input', 'sb-search-input', {
      type: 'search', autocomplete: 'off', spellcheck: false,
      on: { input: () => { search = searchInput.value; searchLower = search.trim().toLowerCase().replace(/^\/+/, ''); clearSearchBtn.hidden = !search; renderDeck() } },
    })
    tr(searchInput, 'searchPlaceholder', 'placeholder'); tr(searchInput, 'searchLabel', 'aria-label')
    const clearSearchBtn = mkBtn(null, 'sb-search-clear', 'close', () => {
      search = searchLower = searchInput.value = ''; clearSearchBtn.hidden = true; renderDeck(); searchInput.focus()
    }, { hidden: true })
    tr(clearSearchBtn, 'clearSearch', 'aria-label')
    const jumpSandboxBtn = mkBtn('', 'sb-btn-hero-ghost', null, () => { sandbox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); sandboxInput.focus() })
    tr(jumpSandboxBtn, 'jumpSandbox')
    const hero = el('header', 'sb-hero', null, makeHeroArt(),
      el('div', 'sb-hero-top', null, el('div', 'sb-hero-brand', null,
        el('div', 'sb-kicker-row', null, el('span', 'sb-kicker-badge', null, el('span', 'sb-kicker-dot', { 'aria-hidden': 'true' }), kickerText)),
        heroTitle, heroLead), heroStats),
      el('div', 'sb-hero-dock', null, openForgeBtn, el('div', 'sb-search-wrap', null, makeIcon('search', 'sb-search-icon'), searchInput, clearSearchBtn), jumpSandboxBtn),
    )
    tr(hero, 'title', 'aria-label')

    const listBannerText = element('span')
    const listRetryBtn = mkBtn('', 'sb-btn is-soft is-xs', 'refresh', () => loadList(true))
    tr(listRetryBtn, 'retry')
    const listBanner = el('div', 'sb-banner', { role: 'status', hidden: true }, listBannerText, listRetryBtn)

    // Forge Studio
    const forgeTitle = el('h2', 'sb-forge-title'), forgeCloseBtn = mkBtn(null, 'sb-icon-close', 'close', closeForge)
    tr(forgeTitle, 'forge.title'); tr(forgeCloseBtn, 'forge.close', 'aria-label')
    const fStep = (num, key) => { const s = element('span'); tr(s, key); return el('div', 'sb-step-label', null, element('span', num, 'sb-step-num'), s) }
    const forgeSourceTitle = element('strong'), forgeSourceHint = element('span')
    const forgeSourceCard = el('div', 'sb-source-card', null, forgeSourceTitle, forgeSourceHint)
    const forgeFocusInput = el('input', 'sb-input', {
      id: 'sbForgeFocus', 'data-settings-keys': 'true', type: 'text', autocomplete: 'off',
      on: {
        input: () => { forgeFocus = forgeFocusInput.value; forgeError = ''; syncForgeMeta() },
        keydown: e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); requestForge(false) } },
      },
    })
    tr(forgeFocusInput, 'forge.focusPlaceholder', 'placeholder'); tr(forgeFocusInput, 'forge.focusLabel', 'aria-label')
    const forgeFocusMeta = element('span', '', 'sb-focus-meta')
    const runForgeBtn = mkBtn('', 'sb-btn is-dark', 'sparkBtn', () => requestForge(false))
    const forgeDraftTag = element('span', '', 'sb-draft-tag')
    const forgeMeter = mkMeter(limits.maxChars, false)
    const forgeFields = mkSpellFields('sbDraft', 'field.hintForge', () => t('spellbook.field.bodyLimit', { max: limits.maxChars }), () => {
      forgeDraft.cmd = forgeFields.cmd.value; forgeDraft.hint = forgeFields.hint.value; forgeDraft.body = forgeFields.body.value
      forgeError = ''; syncForgeMeta()
    }, cat => { forgeDraft.category = cat; forgeError = ''; forgeFields.cat.sync(cat); syncForgeMeta() })
    tr(forgeFields.body, 'forge.draftPlaceholder', 'placeholder')
    const forgeNoticeNode = el('div', 'sb-note', { role: 'status', hidden: true })
    const learnBtn = mkBtn('', 'sb-btn is-primary', 'check', saveForgeDraft)
    const reforgeBtn = mkBtn('', 'sb-btn is-soft', 'refresh', () => requestForge(true)); tr(reforgeBtn, 'forge.reforge')
    const tweakBtn = mkBtn('', 'sb-btn is-soft', 'edit', () => forgeFields.body.focus()); tr(tweakBtn, 'forge.tweak')
    const forge = el('section', 'sb-forge', { id: 'sbForgeStudio', hidden: true },
      el('div', 'sb-forge-header', null, el('div', 'sb-forge-title-group', null, element('span', '/spell', 'sb-badge'), forgeTitle), forgeCloseBtn),
      el('div', 'sb-forge-body', null,
        el('div', 'sb-forge-col', null, fStep('1', 'forge.stepSource'), forgeSourceCard, fStep('2', 'forge.stepFocus'), el('div', 'sb-focus-wrap', null, forgeFocusInput, forgeFocusMeta), el('div', null, null, runForgeBtn)),
        el('div', 'sb-forge-col', null, fStep('3', 'forge.stepDraft'), el('div', 'sb-draft-box', null,
          el('div', 'sb-draft-meta', null, forgeDraftTag, forgeMeter.wrap),
          forgeFields.row2, el('div', null, null, forgeFields.bodyLbl, forgeFields.body),
          el('div', null, null, forgeFields.catLbl, forgeFields.cat.row),
          forgeNoticeNode, forgeFields.err, el('div', 'sb-forge-actions', null, learnBtn, reforgeBtn, tweakBtn))),
      ),
    )
    tr(forge, 'forgeBtn', 'aria-label')

    // Filter Rail
    const scopeBtns = {}, scopeCnts = {}
    const scopeTabs = el('div', 'sb-segmented', {
      role: 'tablist',
      on: { click: e => { const b = e.target.closest('[data-scope]'); if (b && b.dataset.scope !== scope) { scope = b.dataset.scope; renderFilters(); renderDeck() } } },
    }, ...[['all', 'scopeAll'], ['builtin', 'scopeBuiltin'], ['custom', 'scopeCustom']].map(([key, lk]) => {
      const lbl = element('span'), cnt = element('span', '0', 'sb-seg-count'); tr(lbl, lk)
      const b = el('button', 'sb-seg-btn', { type: 'button', role: 'tab', 'data-scope': key, 'aria-selected': String(key === scope) }, lbl, cnt)
      scopeBtns[key] = b; scopeCnts[key] = cnt; return b
    }))
    tr(scopeTabs, 'scopeLabel', 'aria-label')
    const catChips = el('div', 'sb-cat-chips', {
      role: 'group',
      on: { click: e => { const b = e.target.closest('[data-cat]'); if (b && b.dataset.cat !== category) { category = b.dataset.cat; renderFilters(); renderDeck() } } },
    })
    tr(catChips, 'catFilterLabel', 'aria-label')
    const filterRail = el('div', 'sb-filter-rail', null, scopeTabs, catChips)
    tr(filterRail, 'scopeLabel', 'aria-label')

    // Deck (delegated clicks, cached cards)
    const emptyText = element('p')
    const emptyResetBtn = mkBtn('', 'sb-btn is-soft', null, () => { scope = category = 'all'; search = searchLower = searchInput.value = ''; renderFilters(); renderDeck() })
    const emptyForgeBtn = mkBtn('', 'sb-btn is-primary', 'sparkBtn', () => openForge('', false))
    const emptyNode = el('div', 'sb-empty', null, emptyText, el('div', 'sb-empty-actions', null, emptyResetBtn, emptyForgeBtn))
    const deck = el('section', 'sb-deck', {
      on: {
        click: e => {
          const tryBtn = e.target.closest('.sb-card-try')
          if (tryBtn) { e.stopPropagation(); loadIntoSandbox(tryBtn.closest('.sb-card').dataset.spellId); return }
          const selBtn = e.target.closest('.sb-card-select')
          if (selBtn) selectCard(selBtn.closest('.sb-card').dataset.spellId)
        },
      },
    })
    tr(deck, 'deckLabel', 'aria-label')

    // Inspector (persistent view + edit shells; built-ins omit edit/forget buttons from DOM)
    const inspSigil = el('div', 'sb-sigil is-lg', { 'aria-hidden': 'true' })
    const inspCmd = el('h2', 'sb-inspector-cmd'), inspBadge = el('span', 'sb-pill'), inspUses = el('span', 'sb-meter-text'), inspOrigin = el('p', 'sb-inspector-origin')
    const inspTryBtn = mkBtn('', 'sb-btn is-primary', 'play', () => selectedId && loadIntoSandbox(selectedId)); tr(inspTryBtn, 'insp.tryBtn')
    const inspCopyBtn = mkBtn('', 'sb-btn is-soft', 'copy', () => { const sp = findSpell(selectedId); if (sp) copyText(sp.body, t('spellbook.insp.copiedToast', { cmd: sp.cmd })) }); tr(inspCopyBtn, 'insp.copyBtn')
    const inspEditBtn = mkBtn('', 'sb-btn is-soft', 'edit', () => {
      const sp = findSpell(selectedId); if (!sp || sp.builtin) return
      editingId = sp.id; editDraft = { cmd: sp.cmd, hint: sp.hint, body: sp.body, category: sp.category }; editError = ''; confirmForgetId = null
      renderInspector(); editFields.hint.focus()
    }); tr(inspEditBtn, 'insp.editBtn')
    const inspForgetBtn = mkBtn('', 'sb-btn is-danger-soft', 'trash', () => { confirmForgetId = selectedId; renderInspector() }); tr(inspForgetBtn, 'insp.forgetBtn')
    const inspCancelEdit = mkBtn('', 'sb-btn is-soft', null, () => { editingId = null; editDraft = null; editError = ''; renderInspector() }); tr(inspCancelEdit, 'insp.cancel')
    const inspSaveEdit = mkBtn('', 'sb-btn is-primary', null, () => { const sp = findSpell(editingId); if (sp) saveEditedSpell(sp) })
    const inspViewActions = el('div', 'sb-inspector-actions', null, inspTryBtn, inspCopyBtn)
    const inspEditActions = el('div', 'sb-inspector-actions', { hidden: true }, inspCancelEdit, inspSaveEdit)
    const inspStripLabel = el('span', 'sb-menu-strip-label'), inspStripCmd = el('span', 'sb-menu-strip-cmd'), inspStripHint = el('span', 'sb-menu-strip-hint')
    const inspBodyLbl = el('span', 'sb-prompt-label'), inspMeter = mkMeter(limits.maxChars, true), inspBodyText = el('p', 'sb-prompt-text')
    const inspViewBody = el('div', 'sb-prompt-well', null, el('div', 'sb-prompt-head', null, inspBodyLbl, inspMeter.wrap), inspBodyText)
    const inspReadonlyStrong = element('strong'), inspReadonlyRest = document.createTextNode('')
    const inspReadonly = el('div', 'sb-readonly-note', { hidden: true }, makeIcon('lock'), el('span', null, null, inspReadonlyStrong, inspReadonlyRest))
    const inspForgetMsg = element('span')
    const inspForgetCancel = mkBtn('', 'sb-btn is-soft is-xs', null, () => { confirmForgetId = null; renderInspector() }); tr(inspForgetCancel, 'insp.forgetCancel')
    const inspForgetDo = mkBtn('', 'sb-btn is-danger is-xs', null, () => { const sp = findSpell(confirmForgetId); if (sp) forgetSpell(sp) })
    const inspForgetBar = el('div', 'sb-forget-bar', { role: 'alert', hidden: true }, inspForgetMsg, el('div', 'sb-forget-actions', null, inspForgetCancel, inspForgetDo))
    const editMeter = mkMeter(limits.maxChars, true)
    const editFields = mkSpellFields('sbEdit', 'field.hint', () => keyText('insp.bodyLabelEdit'), () => {
      if (!editDraft) return
      editDraft.cmd = editFields.cmd.value; editDraft.hint = editFields.hint.value; editDraft.body = editFields.body.value; editError = ''
      syncEditLive()
    }, cat => { if (!editDraft) return; editDraft.category = cat; editError = ''; inspector.dataset.cat = cat; editFields.cat.sync(cat); editFields.err.hidden = true })
    const inspEditBody = el('div', 'sb-edit-grid', { hidden: true },
      editFields.row2, el('div', null, null, el('div', 'sb-prompt-head', null, editFields.bodyLbl, editMeter.wrap), editFields.body),
      el('div', null, null, editFields.catLbl, editFields.cat.row), editFields.err)
    const inspBody = el('div', 'sb-inspector-body', null,
      el('div', 'sb-menu-strip', null, inspStripLabel, el('div', 'sb-menu-strip-item', null, inspStripCmd, inspStripHint)),
      inspViewBody, inspReadonly)
    const inspector = el('section', 'sb-inspector sb-tone', { hidden: true },
      el('div', 'sb-inspector-top', null,
        el('div', 'sb-inspector-id', null, inspSigil, el('div', 'sb-inspector-titles', null, el('div', 'sb-inspector-cmd-line', null, inspCmd, inspBadge, inspUses), inspOrigin)),
        inspViewActions, inspEditActions),
      inspBody)
    tr(inspector, 'insp.label', 'aria-label')

    // Try Desk Sandbox
    const sandboxBadge = el('span', 'sb-badge is-neutral'), sandboxTitle = el('h2', 'sb-sandbox-title'), sandboxSub = el('div', 'sb-sandbox-sub')
    tr(sandboxBadge, 'sandbox.badge'); tr(sandboxTitle, 'sandbox.title'); tr(sandboxSub, 'sandbox.sub')
    const toggleMenuBtn = mkBtn('', 'sb-btn is-soft is-xs', null, () => {
      if (menuOpen) return closeSlashMenu()
      if (!sandboxInput.value.trim()) sandboxInput.value = '/'
      setCaretEnd(sandboxInput); updateSlashMenu(true)
    }); tr(toggleMenuBtn, 'sandbox.toggleMenu')
    const quickSpellBtn = mkBtn('', 'sb-btn is-soft is-xs', null, () => {
      sandboxInput.value = '/spell '; closeSlashMenu(); syncComposerStatus(); setCaretEnd(sandboxInput); updatePreviewFromInput()
    }); tr(quickSpellBtn, 'sandbox.quickSpell')
    const sHL = element('span'), sHR = element('span'), sFL = element('span'), sFR = element('span')
    tr(sHL, 'sandbox.menuMatch'); tr(sHR, 'sandbox.menuKeys'); tr(sFL, 'sandbox.menuFootLeft'); tr(sFR, 'sandbox.menuFootRight')
    const slashList = el('div', 'sb-slash-list', {
      id: 'sbSlashList', role: 'listbox',
      on: {
        mousedown: e => { if (e.target.closest('.sb-slash-opt')) e.preventDefault() },
        click: e => { const r = e.target.closest('.sb-slash-opt'); if (r) chooseMenuIndex(Number(r.dataset.idx)) },
        mousemove: e => { const r = e.target.closest('.sb-slash-opt'); if (!r) return; const i = Number(r.dataset.idx); if (i !== menuSelected) { menuSelected = i; highlightMenuOption(false) } },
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
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); menuSelected = (menuSelected + (e.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length; highlightMenuOption(true) }
            else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); chooseMenuIndex(menuSelected) }
            else if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu() }
          } else if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); runSandboxPreview() }
        },
      },
    })
    tr(sandboxInput, 'sandbox.inputLabel', 'aria-label'); tr(sandboxInput, 'sandbox.placeholder', 'placeholder')
    const composerStatusDot = el('span', 'sb-status-dot'), composerStatusText = element('span')
    const clearComposerBtn = mkBtn('', 'sb-btn is-soft is-xs', null, () => {
      sandboxInput.value = ''; closeSlashMenu(); previewState = { kind: 'idle', spell: null, appendix: '', raw: '' }; syncComposerStatus(); renderDispatch(); sandboxInput.focus()
    }); tr(clearComposerBtn, 'sandbox.clear')
    const previewBtn = mkBtn('', 'sb-btn is-primary is-xs', null, runSandboxPreview); tr(previewBtn, 'sandbox.previewBtn')
    const dispatchUserLabel = el('span', 'sb-dispatch-label'), dispatchUserBubble = el('div', 'sb-dispatch-bubble')
    const dispatchModelLabel = el('span', 'sb-dispatch-label'), dispatchFxBanner = el('span', 'sb-fx-banner', { hidden: true })
    tr(dispatchUserLabel, 'sandbox.bubbleLabel'); tr(dispatchModelLabel, 'sandbox.expandedLabel')
    const copyExpandedBtn = mkBtn('', 'sb-btn is-soft is-xs', 'copy', () => { const text = expandedCopyText(); if (text) copyText(text, keyText('insp.copiedExpandedToast')) })
    tr(copyExpandedBtn, 'insp.copyBtn')
    const dispatchExpandedBody = el('p', 'sb-dispatch-expanded'), dispatchAppendixBox = el('div', 'sb-dispatch-appendix', { hidden: true })
    const dispatchModelCard = el('div', 'sb-dispatch-card', null,
      el('div', 'sb-dispatch-head', null, dispatchModelLabel, el('div', 'sb-dispatch-head-right', null, dispatchFxBanner, copyExpandedBtn)),
      dispatchExpandedBody, dispatchAppendixBox)
    const sandbox = el('section', 'sb-sandbox', null,
      el('div', 'sb-sandbox-head', null,
        el('div', 'sb-sandbox-title-wrap', null, sandboxBadge, el('div', null, null, sandboxTitle, sandboxSub)),
        el('div', 'sb-quick-row', null, toggleMenuBtn, quickSpellBtn,
          mkBtn('/poteto', 'sb-btn is-soft is-xs', null, () => loadIntoSandbox('poteto')),
          mkBtn('/bloodlust', 'sb-btn is-soft is-xs', null, () => loadIntoSandbox('bloodlust')))),
      el('div', 'sb-sandbox-body', null, slashMenu,
        el('div', 'sb-composer-box', null, sandboxInput, el('div', 'sb-composer-bar', null,
          el('div', 'sb-composer-status', null, composerStatusDot, composerStatusText),
          el('div', 'sb-composer-actions', null, clearComposerBtn, previewBtn))),
        el('div', 'sb-dispatch-grid', null, el('div', 'sb-dispatch-card', null, el('div', 'sb-dispatch-head', null, dispatchUserLabel), dispatchUserBubble), dispatchModelCard)),
    )
    tr(sandbox, 'sandbox.title', 'aria-label')

    const footNote = el('footer', 'sb-foot'); tr(footNote, 'footNote', null, { max: limits.maxChars })
    const toastTextNode = element('span')
    const toastUndoBtn = mkBtn('', 'sb-toast-undo', null, restoreForgotten, { hidden: true }); tr(toastUndoBtn, 'insp.undo')
    const toastPill = el('div', 'sb-toast', { role: 'status', 'aria-live': 'polite', hidden: true }, toastTextNode, toastUndoBtn)
    const shell = el('div', 'sb-shell', null, el('div', 'sb-stack', null, hero, listBanner, forge, filterRail, deck, inspector, sandbox, footNote), toastPill)
    pane.replaceChildren(shell)
    dialog?.addEventListener('settings-escape', e => { if (shown && menuOpen) { e.preventDefault(); closeSlashMenu(); sandboxInput.focus() } })

    ui = {
      shell, statVals, openForgeBtn, searchInput, clearSearchBtn, listBanner, listBannerText, listRetryBtn,
      forge, forgeSourceCard, forgeSourceTitle, forgeSourceHint, forgeFocusInput, forgeFocusMeta,
      runForgeBtn, forgeDraftBox: forgeFields.err.parentElement, forgeDraftTag, forgeMeter, forgeFields, forgeNoticeNode, learnBtn, reforgeBtn,
      scopeBtns, scopeCnts, catChips, deck, emptyNode, emptyText, emptyResetBtn, emptyForgeBtn,
      inspector, inspBody, inspSigil, inspCmd, inspBadge, inspUses, inspOrigin, inspEditBtn, inspForgetBtn,
      inspCancelEdit, inspSaveEdit, inspViewActions, inspEditActions, inspStripLabel, inspStripCmd, inspStripHint,
      inspBodyLbl, inspMeter, inspBodyText, inspViewBody, inspReadonly, inspReadonlyStrong, inspReadonlyRest,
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
    for (const fn of labels) fn()
  }

  function showToast(message, withUndo = false) {
    if (!ui) return
    clearTimeout(toastTimer)
    toastHasUndo = withUndo && Boolean(pendingUndo)
    ui.toastTextNode.textContent = message
    ui.toastUndoBtn.hidden = !toastHasUndo
    ui.toastPill.hidden = false
    toastTimer = setTimeout(() => { ui.toastPill.hidden = true; toastHasUndo = false; ui.toastUndoBtn.hidden = true }, withUndo ? 8000 : 2800)
  }

  async function copyText(text, okMsg) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard')
      await navigator.clipboard.writeText(text)
      showToast(okMsg)
    } catch {
      try {
        const ta = el('textarea', 'sr-only', { readonly: true, value: text })
        ui.shell.append(ta); ta.select()
        const ok = document.execCommand('copy'); ta.remove()
        showToast(ok ? okMsg : keyText('insp.copyFailed'))
      } catch { showToast(keyText('insp.copyFailed')) }
    }
  }

  function applyCustomSpells(nextList) {
    customSpells = Array.isArray(nextList) ? nextList.map(item => indexSpell(item, false)) : []
    rebuildMap()
    for (const id of cardCache.keys()) if (!allMap.has(id)) cardCache.delete(id)
    listLoaded = true
    listLoading = false
    listError = ''
    if (selectedId && !allMap.has(selectedId)) selectedId = customSpells[0]?.id || builtins[0].id
    if (editingId && (!allMap.has(editingId) || allMap.get(editingId).builtin)) { editingId = null; editDraft = null; editError = '' }
    if (confirmForgetId && (!allMap.has(confirmForgetId) || allMap.get(confirmForgetId).builtin)) confirmForgetId = null
  }

  async function loadList(force = false) {
    if (!workspace.view()?.ready || (listLoading && !force)) return
    const seq = ++listSeq
    listLoading = true; listError = ''
    renderListBanner()
    try {
      const data = await workspace.spells({ action: 'list' })
      if (seq !== listSeq || !shown) return
      dataVersion += 1; applyCustomSpells(data?.spells); listError = ''
    } catch (error) {
      if (seq !== listSeq || !shown) return
      listError = error?.message || keyText('loadFailed')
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
    const bc = builtins.length, cc = customSpells.length, total = bc + cc
    ui.statVals[0].textContent = ui.scopeCnts.all.textContent = String(total)
    ui.statVals[1].textContent = ui.scopeCnts.custom.textContent = String(cc)
    ui.statVals[2].textContent = ui.scopeCnts.builtin.textContent = String(bc)
    for (const k of ['all', 'builtin', 'custom']) ui.scopeBtns[k].setAttribute('aria-selected', String(k === scope))
    const present = new Set(customSpells.map(s => s.category))
    const activeCats = ['all', ...SPELL_CATEGORIES.filter(c => present.has(c))]
    if (category !== 'all' && !activeCats.includes(category)) category = 'all'
    reconcile(ui.catChips, activeCats.map(cat => {
      let btn = catBtnCache.get(cat)
      if (!btn) { btn = el('button', 'sb-cat-chip', { type: 'button', 'data-cat': cat }); catBtnCache.set(cat, btn) }
      const lbl = cat === 'all' ? keyText('cat.all') : catText(cat)
      if (btn.textContent !== lbl) btn.textContent = lbl
      btn.setAttribute('aria-pressed', String(cat === category))
      return btn
    }))
    ui.clearSearchBtn.hidden = !search
  }

  function getCardEntry(sp) {
    let entry = cardCache.get(sp.id)
    if (!entry) {
      const sigilBox = el('div', 'sb-sigil', { 'aria-hidden': 'true' })
      const cmd = element('span', '', 'sb-card-cmd'), badge = element('span', '', 'sb-pill')
      const newPill = el('span', 'sb-pill is-new', { hidden: true })
      const hint = element('p', '', 'sb-card-hint'), snippet = element('p', '', 'sb-card-snippet')
      const selectBtn = el('button', 'sb-card-select', { type: 'button', 'aria-pressed': 'false' },
        el('div', 'sb-card-head', null, sigilBox, el('div', 'sb-card-id', null, el('div', 'sb-card-cmd-row', null, cmd, badge, newPill)), element('span', '', 'sb-card-index')),
        hint, snippet)
      const meter = mkMeter(limits.maxChars, false), tryBtn = mkBtn('', 'sb-card-try', 'play')
      const card = el('article', 'sb-card sb-tone', { 'data-spell-id': sp.id }, selectBtn, el('div', 'sb-card-foot', null, meter.wrap, tryBtn))
      entry = { card, selectBtn, sigilBox, cmd, badge, newPill, hint, snippet, meter, tryBtn, sig: '', sigilKey: '', badgeKey: '' }
      cardCache.set(sp.id, entry)
    }
    return entry
  }

  function updateCardEntry(entry, sp, selected, isNew) {
    const sig = `${sp.revision ?? ''}|${sp.cmd}|${sp.hint}|${sp.category}|${sp.charCount}|${isNew}|${labelsLocale}`
    if (entry.sig !== sig) {
      entry.sig = sig
      entry.card.dataset.cat = sp.builtin ? 'builtin' : sp.category
      entry.card.dataset.builtin = String(Boolean(sp.builtin))
      if (entry.sigilKey !== sp.sigil) { entry.sigilKey = sp.sigil; entry.sigilBox.replaceChildren(makeSigil(sp.sigil)) }
      entry.cmd.textContent = '/' + sp.cmd
      const badgeKey = (sp.builtin ? 'ro|' : sp.category + '|') + labelsLocale
      if (entry.badgeKey !== badgeKey) {
        entry.badgeKey = badgeKey
        entry.badge.className = 'sb-pill' + (sp.builtin ? ' is-readonly' : '')
        if (sp.builtin) entry.badge.replaceChildren(makeIcon('lock'), document.createTextNode(keyText('readonly')))
        else entry.badge.textContent = catText(sp.category)
      }
      entry.newPill.hidden = !isNew
      if (isNew) entry.newPill.textContent = keyText('newBadge')
      entry.hint.textContent = sp.hint; entry.snippet.textContent = sp.snippet
      syncMeter(entry.meter, sp.builtin ? limits.maxChars : sp.charCount, limits.maxChars,
        sp.builtin ? t('spellbook.meterBuiltin', { count: sp.charCount }) : t('spellbook.meterCustom', { count: sp.charCount, max: limits.maxChars }),
        !sp.builtin && sp.charCount > limits.maxChars)
      setBtnText(entry.tryBtn, keyText('tryShort')); entry.tryBtn.title = keyText('tryTitle')
    }
    entry.card.classList.toggle('is-selected', selected)
    entry.selectBtn.setAttribute('aria-pressed', String(selected))
  }

  function selectCard(id) {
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
    const q = searchLower, nodes = []
    for (const sp of builtins.concat(customSpells)) {
      if (scope === 'builtin' && !sp.builtin) continue
      if (scope === 'custom' && sp.builtin) continue
      if (category !== 'all' && sp.category !== category) continue
      if (q && !sp.searchKey.includes(q) && !catText(sp.category).toLowerCase().includes(q)) continue
      const entry = getCardEntry(sp)
      updateCardEntry(entry, sp, sp.id === selectedId, Boolean(newSpellId && sp.id === newSpellId))
      nodes.push(entry.card)
    }
    if (!nodes.length) {
      const hasFilter = scope !== 'all' || category !== 'all' || search.trim() !== ''
      ui.emptyText.textContent = keyText(hasFilter ? 'emptyMatch' : 'emptyCustom')
      ui.emptyResetBtn.hidden = !hasFilter
      setBtnText(ui.emptyResetBtn, keyText('emptyReset')); setBtnText(ui.emptyForgeBtn, keyText('emptyForge'))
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
    ui.editFields.err.hidden = !editError; ui.editFields.err.textContent = editError
  }

  function renderInspector() {
    if (!ui) return
    let sp = findSpell(selectedId)
    if (!sp) { sp = builtins[0] || customSpells[0] || null; selectedId = sp?.id || '' }
    if (!sp) { ui.inspector.hidden = true; return }
    const isEditing = !sp.builtin && editingId === sp.id && Boolean(editDraft)
    ui.inspector.hidden = false; ui.inspector.dataset.spellId = sp.id
    ui.inspector.dataset.cat = sp.builtin ? 'builtin' : (isEditing ? editDraft.category : sp.category)
    const sigilKey = isEditing ? editDraft.category : sp.sigil
    if (ui.inspSigilKey !== sigilKey) { ui.inspSigilKey = sigilKey; ui.inspSigil.replaceChildren(makeSigil(sigilKey)) }
    ui.inspViewActions.hidden = isEditing; ui.inspEditActions.hidden = !isEditing
    ui.inspViewBody.hidden = isEditing
    if (isEditing) { if (!ui.inspEditBody.parentNode) ui.inspBody.append(ui.inspEditBody); ui.inspEditBody.hidden = false }
    else ui.inspEditBody.remove()
    ui.inspOrigin.textContent = keyText(sp.builtin ? 'insp.originBuiltin' : 'insp.originCustom')
    if (isEditing) {
      ui.inspCmd.textContent = t('spellbook.insp.editTitle', { cmd: sp.cmd })
      ui.inspBadge.className = 'sb-pill'; ui.inspBadge.textContent = keyText('insp.syncTag')
      ui.inspUses.hidden = ui.inspReadonly.hidden = true; ui.inspForgetBar.remove()
      ui.inspStripLabel.textContent = keyText('insp.menuPreviewEdit')
      ui.inspCancelEdit.disabled = ui.inspSaveEdit.disabled = editSaving
      setBtnText(ui.inspSaveEdit, keyText(editSaving ? 'insp.saving' : 'insp.save'))
      ui.editFields.setValues(editDraft); syncEditLive()
      return
    }
    ui.inspCmd.textContent = '/' + sp.cmd
    ui.inspBadge.className = 'sb-pill' + (sp.builtin ? ' is-readonly' : '')
    if (sp.builtin) ui.inspBadge.replaceChildren(makeIcon('lock'), document.createTextNode(keyText('readonlyFull')))
    else ui.inspBadge.textContent = catText(sp.category)
    ui.inspUses.hidden = sp.builtin || !Number.isSafeInteger(sp.uses)
    if (!ui.inspUses.hidden) ui.inspUses.textContent = t('spellbook.insp.uses', { count: sp.uses })
    // Built-in cards must not expose edit/forget buttons in the DOM.
    if (sp.builtin) { ui.inspEditBtn.remove(); ui.inspForgetBtn.remove() }
    else { if (!ui.inspEditBtn.parentNode) ui.inspViewActions.append(ui.inspEditBtn, ui.inspForgetBtn); ui.inspForgetBtn.disabled = forgettingId === sp.id }
    ui.inspStripLabel.textContent = keyText('insp.menuPreview')
    ui.inspStripCmd.textContent = '/' + sp.cmd; ui.inspStripHint.textContent = sp.hint
    ui.inspBodyLbl.textContent = keyText(sp.builtin ? 'insp.bodyLabelBuiltin' : 'insp.bodyLabelCustom')
    syncMeter(ui.inspMeter, sp.builtin ? limits.maxChars : sp.charCount, limits.maxChars,
      sp.builtin ? t('spellbook.meterDetailBuiltin', { count: sp.charCount }) : t('spellbook.meterDetailCustom', { count: sp.charCount, max: limits.maxChars }),
      !sp.builtin && sp.charCount > limits.maxChars)
    ui.inspBodyText.textContent = sp.body
    ui.inspReadonly.hidden = !sp.builtin
    if (sp.builtin) { ui.inspReadonlyStrong.textContent = keyText('insp.readonlyNoteTitle'); ui.inspReadonlyRest.nodeValue = t('spellbook.insp.readonlyNoteBody', { cmd: sp.cmd }) }
    const showConfirm = !sp.builtin && confirmForgetId === sp.id
    if (showConfirm) {
      if (!ui.inspForgetBar.parentNode) ui.inspBody.append(ui.inspForgetBar)
      ui.inspForgetBar.hidden = false
      ui.inspForgetMsg.textContent = t('spellbook.insp.forgetConfirm', { cmd: sp.cmd })
      setBtnText(ui.inspForgetDo, keyText(forgettingId === sp.id ? 'insp.forgetting' : 'insp.forgetDo'))
      ui.inspForgetCancel.disabled = ui.inspForgetDo.disabled = forgettingId === sp.id
    } else ui.inspForgetBar.remove()
  }

  async function saveEditedSpell(sp) {
    if (editSaving || !editDraft) return
    const check = validateSpellDraft(editDraft, limits, customSpells, sp.id)
    if (!check.ok) { editError = check.message; syncEditLive(); ui.editFields.focusField(check.field); return }
    editSaving = true; editError = ''; renderInspector()
    try {
      const data = await workspace.spells({ action: 'save', spell: check.spell, id: sp.id, revision: sp.revision })
      listSeq += 1; dataVersion += 1; applyCustomSpells(data?.spells)
      editingId = null; editDraft = null; editError = ''
      const updated = findSpell(sp.id)
      if (updated && previewState.spell?.id === sp.id) previewState = { ...previewState, spell: updated }
      if (shown) { renderAll(); showToast(t('spellbook.insp.updatedToast', { cmd: check.spell.cmd })) }
    } catch (error) { editError = error?.message || keyText('forge.saveFailed') }
    finally { editSaving = false; if (shown) renderInspector() }
  }

  async function forgetSpell(sp) {
    if (forgettingId) return
    forgettingId = sp.id; renderInspector()
    try {
      const data = await workspace.spells({ action: 'forget', id: sp.id, revision: sp.revision })
      listSeq += 1; dataVersion += 1
      pendingUndo = data?.undo?.id && data.undo.revision !== undefined ? data.undo : null
      confirmForgetId = null; editingId = null; editDraft = null
      applyCustomSpells(data?.spells)
      if (previewState.spell?.id === sp.id) previewState = { kind: 'idle', spell: null, appendix: '', raw: '' }
      if (shown) { renderAll(); showToast(t('spellbook.insp.forgottenToast', { cmd: sp.cmd }), Boolean(pendingUndo)) }
    } catch (error) { if (shown) showToast(error?.message || keyText('insp.forgetFailed')) }
    finally { forgettingId = null; if (shown) renderInspector() }
  }

  async function restoreForgotten() {
    if (restoring || !pendingUndo) return
    const target = pendingUndo
    restoring = true; ui.toastUndoBtn.disabled = true
    try {
      const data = await workspace.spells({ action: 'restore', id: target.id, revision: target.revision })
      listSeq += 1; dataVersion += 1; pendingUndo = null; applyCustomSpells(data?.spells); selectedId = target.id
      if (shown) { renderAll(); showToast(t('spellbook.insp.restoredToast', { cmd: findSpell(target.id)?.cmd || '' })) }
    } catch (error) { if (shown) showToast(error?.message || keyText('insp.restoreFailed')) }
    finally { restoring = false; ui.toastUndoBtn.disabled = false }
  }

  function syncForgeSource() {
    const thread = currentThread(), ok = hasThreadHistory(thread)
    ui.forgeSourceCard.classList.toggle('is-warn', !ok)
    ui.forgeSourceTitle.textContent = ok ? t('spellbook.forge.sourceCurrent', { title: thread.title || keyText('forge.sourceUntitled') }) : keyText('forge.sourceNoHistory')
    ui.forgeSourceHint.textContent = keyText('forge.sourceHint')
    return ok
  }
  function syncForgeMeta() {
    if (!ui) return
    const focusLen = countSpellChars(forgeFocus), focusOver = focusLen > limits.maxFocusChars
    ui.forgeFocusMeta.textContent = t('spellbook.forge.focusCount', { count: focusLen, max: limits.maxFocusChars })
    ui.forgeFocusMeta.classList.toggle('is-over', focusOver)
    ui.forgeFocusInput.toggleAttribute('aria-invalid', focusOver)
    const bodyLen = countSpellChars(forgeDraft.body)
    syncMeter(ui.forgeMeter, bodyLen, limits.maxChars, t('spellbook.meterDetailCustom', { count: bodyLen, max: limits.maxChars }), bodyLen > limits.maxChars)
    ui.forgeDraftBox.classList.toggle('is-forging', forging)
    ui.forgeDraftTag.classList.toggle('is-busy', forging)
    ui.forgeDraftTag.textContent = keyText(forging ? 'forge.draftTagForging' : forgeHasCandidate ? 'forge.draftTagReady' : 'forge.draftTag')
    const ok = syncForgeSource()
    setBtnText(ui.runForgeBtn, keyText(forging ? 'forge.extracting' : 'forge.extract'))
    ui.runForgeBtn.disabled = ui.reforgeBtn.disabled = forging || forgeSaving || !ok || focusOver
    setBtnText(ui.learnBtn, keyText(forgeSaving ? 'forge.learning' : 'forge.learn'))
    ui.learnBtn.disabled = forging || forgeSaving
    ui.forgeNoticeNode.hidden = !forgeNotice; ui.forgeNoticeNode.textContent = forgeNotice
    ui.forgeFields.err.hidden = !forgeError; ui.forgeFields.err.textContent = forgeError
  }
  function applyForgeInputs() { if (ui) { ui.forgeFocusInput.value = forgeFocus; ui.forgeFields.setValues(forgeDraft); syncForgeMeta() } }
  function resetForgeDraft() {
    forgeDraft = { cmd: '', hint: '', body: '', category: 'spark' }
    forgeFocus = ''; forgeHasCandidate = false; forgeLastCandidateBody = ''; forgeNotice = forgeError = ''
    applyForgeInputs()
  }
  function openForge(focus, fromComposer) {
    ensureMounted()
    forgeOpen = true; ui.forge.hidden = false; ui.openForgeBtn.setAttribute('aria-expanded', 'true')
    if (fromComposer) forgeFocus = focus
    forgeNotice = forgeError = ''; applyForgeInputs()
    ui.forge.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    if (!fromComposer) { ui.forgeFocusInput.focus(); return true }
    if (!hasThreadHistory(currentThread())) { forging = false; syncForgeMeta(); return false }
    const focusLen = countSpellChars(forgeFocus)
    if (focusLen > limits.maxFocusChars) { forgeError = t('spellbook.forge.focusTooLong', { max: limits.maxFocusChars, count: focusLen }); syncForgeMeta(); ui.forgeFocusInput.focus(); return false }
    void requestForge(false); return true
  }
  const openForgeFromComposer = (focus = '') => openForge(focus, true)
  function closeForge() {
    forgeSeq += 1; forging = forgeSaving = false; forgeOpen = false
    if (ui) { ui.forge.hidden = true; ui.openForgeBtn.setAttribute('aria-expanded', 'false'); syncForgeMeta() }
  }
  async function requestForge(isReforge) {
    const thread = currentThread()
    if (!hasThreadHistory(thread)) { forgeNotice = forgeError = ''; syncForgeMeta(); return }
    const focus = forgeFocus.trim(), focusLen = countSpellChars(focus)
    if (focusLen > limits.maxFocusChars) { forgeError = t('spellbook.forge.focusTooLong', { max: limits.maxFocusChars, count: focusLen }); syncForgeMeta(); return }
    const originThreadId = thread.id, seq = ++forgeSeq
    const payload = { action: 'forge', threadId: originThreadId, focus }
    if (isReforge) {
      const prev = forgeDraft.body.trim() || forgeLastCandidateBody.trim()
      if (prev && countSpellChars(prev) <= limits.maxChars) payload.previous = prev
    }
    forging = true; forgeSaving = false; forgeError = forgeNotice = ''; syncForgeMeta()
    try {
      const data = await workspace.spells(payload)
      if (seq !== forgeSeq || !shown || !forgeOpen) return
      if (currentThreadId() !== originThreadId) { forgeNotice = keyText('forge.sourceSwitched'); return }
      const c = data?.candidate
      if (!c || !String(c.body ?? '').trim()) { forgeError = keyText('forge.emptyCandidate'); return }
      forgeDraft = { cmd: normalizeCmdInput(c.cmd), hint: String(c.hint ?? '').trim(), body: String(c.body ?? '').trim(), category: normalizeCategory(c.category) }
      forgeLastCandidateBody = forgeDraft.body; forgeHasCandidate = true; applyForgeInputs()
    } catch (error) {
      if (seq !== forgeSeq || !shown || !forgeOpen) return
      if (currentThreadId() !== originThreadId) { forgeNotice = keyText('forge.sourceSwitched'); return }
      forgeError = error?.message || keyText('forge.failed')
    } finally { if (seq === forgeSeq) { forging = false; syncForgeMeta() } }
  }
  async function saveForgeDraft() {
    if (forging || forgeSaving) return
    if (customSpells.length >= limits.maxEntries) { forgeError = t('spellbook.limitReached', { max: limits.maxEntries }); syncForgeMeta(); return }
    const check = validateSpellDraft(forgeDraft, limits, customSpells)
    if (!check.ok) { forgeError = check.message; syncForgeMeta(); ui.forgeFields.focusField(check.field); return }
    const saveSeq = forgeSeq, originThreadId = currentThreadId(), saveDataVersion = dataVersion
    const isCurrent = () => saveSeq === forgeSeq && shown && forgeOpen && currentThreadId() === originThreadId
    forgeSaving = true; forgeError = ''; syncForgeMeta()
    try {
      const data = await workspace.spells({ action: 'save', spell: check.spell })
      const current = isCurrent()
      let applied = false
      if (current || saveDataVersion === dataVersion) {
        listSeq += 1; dataVersion += 1; applyCustomSpells(data?.spells)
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
      scope = category = 'all'; search = searchLower = ui.searchInput.value = ''
      if (created) { selectedId = created.id; newSpellId = created.id }
      resetForgeDraft(); closeForge()
      renderAll()
      if (created) { previewState = { kind: 'spell', spell: created, appendix: '', raw: '/' + created.cmd }; renderDispatch() }
      showToast(t('spellbook.forge.savedToast', { cmd: check.spell.cmd }))
    } catch (error) {
      if (!isCurrent()) return
      forgeError = error?.message || keyText('forge.saveFailed'); syncForgeMeta()
    } finally { if (saveSeq === forgeSeq) { forgeSaving = false; syncForgeMeta() } }
  }

  function slashCandidates(query) {
    const q = query.toLowerCase(), taken = customCmds(), rows = []
    for (const sp of builtins.concat(customSpells)) {
      if (q && !sp.menuKey.includes(q)) continue
      rows.push({ cmd: sp.cmd, hint: sp.hint, kind: sp.builtin ? sp.id : 'spell', spellId: sp.id, isNew: Boolean(newSpellId && sp.id === newSpellId) })
    }
    for (const [cmd, kind, key] of [['spell', 'forge', 'sandbox.actionSpell'], ['compact', 'action', 'sandbox.actionCompact'], ['new', 'action', 'sandbox.actionNew']]) {
      if (taken.has(cmd)) continue
      const hint = keyText(key)
      if (!q || cmd.includes(q) || hint.toLowerCase().includes(q)) rows.push({ cmd, kind, hint })
    }
    return rows
  }
  const closeSlashMenu = () => { menuOpen = false; menuItems = []; menuToken = null; if (ui) { ui.slashMenu.hidden = true; ui.sandboxInput.removeAttribute('aria-activedescendant') } }
  function updateSlashMenu(forceOpen = false) {
    const pos = ui.sandboxInput.selectionStart ?? ui.sandboxInput.value.length
    const match = /^\s*\/([^\s]*)$/.exec(ui.sandboxInput.value.slice(0, pos))
    if (match) { menuItems = slashCandidates(match[1]); menuToken = { start: pos - match[1].length - 1, end: pos }; menuSelected = 0; menuOpen = menuItems.length > 0 }
    else if (forceOpen) { menuItems = slashCandidates(''); menuToken = { start: pos, end: pos }; menuSelected = 0; menuOpen = menuItems.length > 0 }
    else { closeSlashMenu(); syncComposerStatus(); return }
    renderSlashMenu(); syncComposerStatus()
  }
  function renderSlashMenu() {
    if (!ui || !menuOpen || !menuItems.length) { if (ui) { ui.slashMenu.hidden = true; ui.sandboxInput.removeAttribute('aria-activedescendant') } return }
    ui.slashMenu.hidden = false
    const nodes = menuItems.map((item, idx) => {
      const key = item.kind + ':' + (item.spellId || item.cmd)
      let row = menuOptCache.get(key)
      if (!row) {
        const cls = item.kind === 'poteto' ? ' is-poteto' : item.kind === 'bloodlust' ? ' is-bloodlust' : item.kind === 'forge' || item.kind === 'action' ? ' is-action' : ''
        const btn = el('button', 'sb-slash-opt' + cls, { type: 'button', tabIndex: -1, role: 'option' })
        const cmdEl = element('span', '/' + item.cmd, 'sb-slash-cmd'), hintEl = element('span', '', 'sb-slash-hint'), newEl = el('span', 'sb-pill is-new', { hidden: true })
        btn.append(cmdEl, hintEl, newEl)
        if (item.kind === 'poteto' || item.kind === 'bloodlust') btn.append(el('span', 'sb-pill is-readonly', null, makeIcon('lock'), document.createTextNode('')))
        else if (item.kind === 'forge' || item.kind === 'action') btn.append(element('span', '', 'sb-pill is-forge'))
        row = { btn, cmdEl, hintEl, newEl, tagEl: btn.lastChild, sig: '' }
        menuOptCache.set(key, row)
      }
      row.btn.id = 'sb-opt-' + idx; row.btn.dataset.idx = String(idx)
      row.btn.setAttribute('aria-selected', String(idx === menuSelected))
      const sig = item.cmd + '|' + item.hint + '|' + Boolean(item.isNew) + '|' + labelsLocale
      if (row.sig !== sig) {
        row.sig = sig; row.cmdEl.textContent = '/' + item.cmd; row.hintEl.textContent = item.hint
        row.newEl.hidden = !item.isNew; if (item.isNew) row.newEl.textContent = keyText('newBadge')
        if (item.kind === 'poteto' || item.kind === 'bloodlust') row.tagEl.lastChild.nodeValue = keyText('readonly')
        else if (item.kind === 'forge') row.tagEl.textContent = keyText('sandbox.actionTagForge')
        else if (item.kind === 'action') row.tagEl.textContent = keyText('sandbox.actionTagNative')
      }
      return row.btn
    })
    reconcile(ui.slashList, nodes)
    // Skip forced scrollIntoView during typing so WKWebView never flushes layout synchronously.
    highlightMenuOption(false)
    if (menuSelected === 0) ui.slashList.scrollTop = 0
  }
  function highlightMenuOption(scroll) {
    const rows = ui.slashList.children
    for (let i = 0; i < rows.length; i++) rows[i].setAttribute('aria-selected', String(i === menuSelected))
    const active = rows[menuSelected]
    if (active) { ui.sandboxInput.setAttribute('aria-activedescendant', active.id); if (scroll) active.scrollIntoView({ block: 'nearest' }) }
  }
  function chooseMenuIndex(index) {
    const item = menuItems[index], token = menuToken
    if (!item || !token) return
    const val = ui.sandboxInput.value, rep = '/' + item.cmd + ' '
    ui.sandboxInput.value = val.slice(0, token.start) + rep + val.slice(token.end)
    const caret = token.start + rep.length
    ui.sandboxInput.focus(); ui.sandboxInput.setSelectionRange(caret, caret)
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
      ui.composerStatusDot.classList.add('is-forge'); ui.composerStatusText.textContent = keyText(parsed.appendix ? 'sandbox.statusSpellFocus' : 'sandbox.statusSpellEmpty')
    } else if (parsed.cmd === 'compact' || parsed.cmd === 'new') {
      ui.composerStatusDot.classList.add('is-forge'); ui.composerStatusText.textContent = t('spellbook.sandbox.statusNative', { cmd: parsed.cmd })
    } else ui.composerStatusText.textContent = t('spellbook.sandbox.statusUnknown', { cmd: parsed.cmd })
  }
  function updatePreviewFromInput() {
    const raw = ui.sandboxInput.value
    if (!raw.trim()) previewState = { kind: 'idle', spell: null, appendix: '', raw: '' }
    else {
      const parsed = parseSpellCommand(raw), matched = parsed && findByCmd(parsed.cmd)
      previewState = matched ? { kind: 'spell', spell: matched, appendix: parsed.appendix, raw }
        : parsed && (parsed.cmd === 'compact' || parsed.cmd === 'new') ? { kind: 'native', cmd: parsed.cmd, spell: null, appendix: '', raw }
        : parsed && parsed.cmd === 'spell' ? { kind: 'forge', spell: null, appendix: parsed.appendix, raw }
        : { kind: 'raw', spell: null, appendix: '', raw }
    }
    renderDispatch()
  }
  function runSandboxPreview() {
    const raw = ui.sandboxInput.value
    if (!raw.trim()) { ui.sandboxInput.focus(); updateSlashMenu(true); return }
    closeSlashMenu()
    const parsed = parseSpellCommand(raw)
    if (parsed && !findByCmd(parsed.cmd) && parsed.cmd === 'spell') { forgeFocus = parsed.appendix; openForge(parsed.appendix, false); return }
    updatePreviewFromInput()
  }
  const expandedCopyText = () => (previewState.kind === 'spell' && previewState.spell ? expandSpellForPreview(previewState.spell, previewState.appendix) : previewState.kind === 'raw' ? previewState.raw : '')
  function renderDispatch() {
    if (!ui) return
    ui.dispatchModelCard.className = 'sb-dispatch-card'
    ui.dispatchFxBanner.hidden = ui.dispatchAppendixBox.hidden = true
    ui.copyExpandedBtn.disabled = !expandedCopyText()
    if (previewState.kind === 'spell' && previewState.spell) {
      const sp = previewState.spell, cmdTok = '/' + sp.cmd, rawTrim = previewState.raw.trimStart()
      const rest = rawTrim.startsWith(cmdTok) ? rawTrim.slice(cmdTok.length).trimEnd() : (previewState.appendix ? ' ' + previewState.appendix : '')
      ui.dispatchUserBubble.replaceChildren(element('span', cmdTok, 'sb-dispatch-bubble-cmd'), ...(rest ? [document.createTextNode(rest)] : []))
      const note = previewState.appendix.trimEnd()
      ui.dispatchExpandedBody.textContent = sp.builtin ? sp.body : guardSpellBody(sp.body.trim())
      if (note.trim()) {
        ui.dispatchAppendixBox.textContent = keyText(sp.id === 'poteto' ? 'sandbox.appendixPoteto' : sp.id === 'bloodlust' ? 'sandbox.appendixBloodlust' : 'sandbox.appendixSpell') + note
        ui.dispatchAppendixBox.hidden = false
      }
      const [cls, fxCls, fxKey] = sp.id === 'poteto' ? ['is-poteto', 'is-pt', 'sandbox.tagPoteto'] : sp.id === 'bloodlust' ? ['is-bloodlust', 'is-bl', 'sandbox.tagBloodlust'] : ['', 'is-ok', 'sandbox.tagMint']
      if (cls) ui.dispatchModelCard.classList.add(cls)
      ui.dispatchFxBanner.className = 'sb-fx-banner ' + fxCls; ui.dispatchFxBanner.textContent = keyText(fxKey); ui.dispatchFxBanner.hidden = false
      return
    }
    const textMap = {
      native: [previewState.raw, keyText(previewState.cmd === 'compact' ? 'sandbox.nativeCompact' : 'sandbox.nativeNew')],
      forge: [previewState.raw, keyText(previewState.appendix ? 'sandbox.statusSpellFocus' : 'sandbox.statusSpellEmpty')],
      raw: [previewState.raw, keyText('sandbox.plainExpanded')],
      idle: [keyText('sandbox.emptyBubble'), keyText('sandbox.emptyExpanded')],
    }
    const [b, e] = textMap[previewState.kind] || textMap.idle
    ui.dispatchUserBubble.textContent = b; ui.dispatchExpandedBody.textContent = e
  }
  function loadIntoSandbox(id) {
    const sp = findSpell(id); if (!sp) return
    ui.sandboxInput.value = '/' + sp.cmd + ' '
    closeSlashMenu(); syncComposerStatus()
    previewState = { kind: 'spell', spell: sp, appendix: '', raw: '/' + sp.cmd }
    renderDispatch(); ui.sandbox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); setCaretEnd(ui.sandboxInput)
    showToast(t('spellbook.sandbox.hintLoaded', { cmd: sp.cmd }))
  }
  function renderAll() {
    if (!ui) return
    syncLabels(); renderListBanner(); renderFilters(); renderDeck(); renderInspector()
    if (forgeOpen) syncForgeMeta()
    if (menuOpen) renderSlashMenu()
    syncComposerStatus(); renderDispatch()
  }

  onLocaleChange(() => { if (!ui) return; renderAll(); if (toastHasUndo && !ui.toastPill.hidden) ui.toastUndoBtn.textContent = keyText('insp.undo') })

  function show(next) {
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
  function sync(view) {
    const nextThreadId = view?.thread?.id || ''
    if (nextThreadId !== lastThreadId) {
      lastThreadId = nextThreadId
      // A hidden draft can also supply "previous" on the next reforge.
      const interrupted = forging
      forgeSeq += 1; forging = forgeSaving = false; resetForgeDraft()
      if (interrupted && forgeOpen && ui) { forgeNotice = keyText('forge.sourceSwitched'); syncForgeMeta() }
    } else if (forgeOpen && ui && isOpen()) syncForgeSource()
  }
  return { show, sync, openForgeFromComposer, dispose() { show(false) } }
}
