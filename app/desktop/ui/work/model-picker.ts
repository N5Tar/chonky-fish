import { apiId, conversationId as providerId } from '../../providers/algorithms/catalog.ts'
import { driverOf, effective } from '../../work/algorithms/provider-settings.ts'
import { t } from '../i18n.ts'
import { effortLabel, isFamilyChoice, modelOptions, selectedOption, type ModelOptionInput, type SelectedModelOption } from './model-options.ts'
import { element, get, providerLabel } from './timeline.ts'

export interface ModelPickerProviderInfo {
  readonly displayName?: string
  readonly name?: string
  readonly color?: string
  readonly disabled?: boolean
  readonly available?: boolean
  readonly checking?: boolean
  readonly reason?: string
  readonly modelsStatus?: string
  readonly modelError?: string
  readonly enabled?: boolean
  readonly overrides?: Readonly<Record<string, boolean | undefined>>
  readonly models?: readonly ModelOptionInput[]
}

export interface ModelPickerState {
  readonly providerSettings?: unknown
  readonly providers?: Readonly<Record<string, ModelPickerProviderInfo | undefined>>
}

export interface ModelPickerThread {
  readonly id?: string
  readonly projectId?: string
  readonly provider: string
  readonly model?: string
  readonly effort?: string
  readonly isDraft?: boolean
}

export interface ModelPickerView {
  readonly state: ModelPickerState
  readonly thread: ModelPickerThread | null | undefined
  readonly canChooseModel?: boolean
}

export interface ModelPickerWorkspace {
  view(): ModelPickerView
  action(type: 'setModel', payload: { readonly provider: string; readonly model: string; readonly effort: string }): void
  action(type: 'loadModels' | 'refreshModels'): void
}

export interface ModelPickerController {
  sync(view: ModelPickerView): void
  close(focus?: boolean): void
}

const EXCLUDED_SCALE_LEVELS = new Set(['none', 'off', 'max', 'ultra', 'persistent', 'default'])
const labelOf = (state: ModelPickerState, id: string): string =>
  state.providers?.[id]?.displayName || state.providers?.[id]?.name || providerLabel[id] || id
const cliDefault: ModelOptionInput = { id: '', get name() { return t('models.followCli') } }

function mustEl(id: string): HTMLElement {
  const node = get(id)
  if (!node) throw new Error('Missing element: #' + id)
  return node
}

function mustButton(id: string): HTMLButtonElement {
  const node = mustEl(id)
  if (!(node instanceof HTMLButtonElement)) throw new Error('Expected button: #' + id)
  return node
}

function mustInput(id: string): HTMLInputElement {
  const node = mustEl(id)
  if (!(node instanceof HTMLInputElement)) throw new Error('Expected input: #' + id)
  return node
}

function templateContent(id: string): DocumentFragment | null {
  const node = get(id)
  return node instanceof HTMLTemplateElement ? node.content : null
}

function optionRow(name: string, selected: boolean, isDefault?: boolean): HTMLButtonElement {
  const row = element('button', '', 'cf-dropdown-option')
  row.classList.toggle('is-selected', selected)
  row.type = 'button'
  row.tabIndex = -1
  row.append(element('span', name, 'cf-dropdown-option-text'))
  if (isDefault && !selected) row.append(element('small', t('models.default')))
  const check = selected ? templateContent('check-icon') : null
  if (check) row.append(check.cloneNode(true))
  return row
}

// As in T3 Code, ordinary levels fill a rising scale. Special levels keep
// their names so e.g. Ultra and Persistent cannot be mistaken for XHigh.
function renderScale({ choice, level }: SelectedModelOption): void {
  const glyph = mustEl('effortGlyph')
  const levels = choice?.efforts?.filter(id => !EXCLUDED_SCALE_LEVELS.has(id)) ?? []
  const key = JSON.stringify([level, levels])
  if (glyph.dataset.scale === key) return
  glyph.dataset.scale = key
  glyph.replaceChildren()
  delete glyph.dataset.label
  if (!level) return
  if (!levels.includes(level) || levels.length < 2 || levels.length > 7) {
    glyph.textContent = effortLabel(level)
    return
  }
  glyph.dataset.label = effortLabel(level)
  const selected = levels.indexOf(level)
  for (let i = 0; i < levels.length; i++) glyph.append(element('i', '', i <= selected ? 'filled' : ''))
}

export function createModelPicker(workspace: ModelPickerWorkspace): ModelPickerController {
  const button = mustButton('modelPicker')
  const menu = mustEl('modelMenu')
  const list = mustEl('modelList')
  const search = mustInput('modelSearch')
  const refresh = mustButton('refreshModels')
  const groups = mustEl('modelGroups')
  const efforts = mustEl('effortList')
  const effortModel = mustEl('effortModel')
  const modelIcon = mustEl('modelIcon')
  const modelLabel = mustEl('modelLabel')
  const draft = mustEl('draft')
  const conversation = mustEl('conversation')
  const draftBox = mustEl('draftBox')
  const baseProviders = Object.keys(providerLabel)
  const groupButtons = new Map<string, HTMLButtonElement>()
  let providers: string[] = baseProviders
  let groupKey = ''
  let current: string | undefined
  let group: string | undefined
  let active: HTMLButtonElement | null = null
  let signature = ''
  let visible: HTMLButtonElement[] = []
  let navigated = false

  const providerButton = (id: string | undefined): HTMLButtonElement | null =>
    id !== undefined ? groupButtons.get(id) ?? null : null

  function syncGroups(state: ModelPickerState): void {
    const providerMap = state.providers
    const seen = new Set<string>()
    const ids: string[] = []
    const pushIfEnabled = (id: string): void => {
      if (seen.has(id)) return
      seen.add(id)
      const info = providerMap?.[id]
      if ((!state.providerSettings || info) && !info?.disabled) ids.push(id)
    }
    for (const id of baseProviders) pushIfEnabled(id)
    if (providerMap) {
      for (const id of Object.keys(providerMap)) {
        if (providerId(id)) pushIfEnabled(id)
      }
    }
    const next = JSON.stringify(ids.map(id => [id, labelOf(state, id), providerMap?.[id]?.color]))
    if (next === groupKey) return
    groupKey = next
    providers = ids
    if (!group || !ids.includes(group)) group = ids[0]
    groupButtons.clear()
    groups.replaceChildren(...ids.map(id => {
      const tab = element('button')
      tab.type = 'button'
      tab.setAttribute('aria-pressed', 'false')
      const content = templateContent('sidebar-' + driverOf(id)) ?? templateContent('sidebar-api')
      const first = content?.firstElementChild
      if (first) {
        const icon = first.cloneNode(true)
        if (icon instanceof Element) {
          icon.classList.add('cli-icon')
          icon.setAttribute('aria-hidden', 'true')
        }
        tab.append(icon)
      }
      tab.dataset.cli = id
      tab.append(element('span', labelOf(state, id), 'truncate'))
      tab.style.color = providerMap?.[id]?.color || ''
      tab.onclick = () => showGroup(id)
      groupButtons.set(id, tab)
      return tab
    }))
  }

  function place(): void {
    if (menu.hidden) return
    const rect = button.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px'
    menu.style.top = Math.max(8, rect.top - menu.offsetHeight - 7) + 'px'
  }

  function highlight(row: HTMLButtonElement | null | undefined, scroll = false): void {
    active?.classList.remove('highlight')
    active = row ?? null
    if (!active) {
      search.removeAttribute('aria-activedescendant')
      return
    }
    active.classList.add('highlight')
    search.setAttribute('aria-activedescendant', active.id)
    if (scroll) active.scrollIntoView({ block: 'nearest' })
  }

  function close(focus = false): void {
    if (menu.hidden) return
    menu.hidden = true
    button.setAttribute('aria-expanded', 'false')
    highlight(null)
    if (focus) draft.focus({ preventScroll: true })
  }

  function focusLevel(): void {
    const row = efforts.querySelector<HTMLElement>('[tabindex="0"]') ?? search
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: 'nearest' })
  }

  function choose(row: HTMLButtonElement | null): void {
    if (!row || menu.hidden || !visible.includes(row)) return
    const { provider = '', model = '', effort = '' } = row.dataset
    if (!provider) return
    group = provider
    navigated = false
    workspace.action('setModel', { provider, model, effort })
    focusLevel()
  }

  function renderEfforts(state: ModelPickerState, thread: ModelPickerThread, { choice, level, name }: SelectedModelOption): void {
    const focused = efforts.contains(document.activeElement)
    effortModel.textContent = thread.model ? name : labelOf(state, thread.provider)
    effortModel.title = effortModel.textContent
    const levels = choice?.efforts ?? []
    const children = document.createDocumentFragment()
    if (!levels.length || !choice) {
      const info = state.providers?.[thread.provider]
      const note = !thread.model ? t('models.chooseEffort')
        : choice ? t('models.noEffort')
        : info?.modelsStatus === 'loading' ? t('models.loading') : t('models.missingEffort')
      children.append(element('div', note, 'model-note'))
    } else {
      const selectedChoice = choice
      for (const id of levels) {
        const selected = id === level
        const row = optionRow(effortLabel(id), selected, id === selectedChoice.defaultEffort)
        row.setAttribute('role', 'radio')
        row.setAttribute('aria-checked', String(selected))
        row.dataset.effort = id
        if (id === selectedChoice.defaultEffort) row.title = effortLabel(id) + t('models.defaultMark')
        if (selected || (!levels.includes(level) && id === levels[0])) row.tabIndex = 0
        row.addEventListener('click', () => {
          if (menu.hidden || !efforts.contains(row)) return
          const isFamily = isFamilyChoice(selectedChoice)
          const targetModel = isFamily ? (selectedChoice.variants.get(id) ?? selectedChoice.id) : selectedChoice.id
          workspace.action('setModel', { provider: thread.provider, model: targetModel, effort: isFamily ? '' : id })
          focusLevel()
        })
        children.append(row)
      }
    }
    efforts.replaceChildren(children)
    if (focused) focusLevel()
  }

  const menuState = (state: ModelPickerState, thread: ModelPickerThread): string =>
    JSON.stringify([state.providers, thread.projectId, thread.provider, thread.model, thread.effort, thread.isDraft])

  function populate(reset = false): void {
    const { state, thread } = workspace.view()
    if (!thread) return
    signature = menuState(state, thread)
    const term = search.value.trim().toLowerCase()
    const selection = selectedOption(state, thread)
    if (reset) navigated = false
    const previous = navigated && active ? { provider: active.dataset.provider, model: active.dataset.model } : null
    const children = document.createDocumentFragment()
    visible = []
    groups.hidden = Boolean(term)
    const anyLoading = providers.some(p => state.providers?.[p]?.modelsStatus === 'loading')
    refresh.disabled = anyLoading || !providers.some(p => state.providers?.[p]?.available)
    refresh.classList.toggle('loading', anyLoading)
    let hasVisibleGroup = false
    for (const provider of providers) {
      const providerName = labelOf(state, provider)
      const tab = providerButton(provider)
      if (tab) {
        tab.title = providerName
        tab.setAttribute('aria-pressed', String(group === provider))
      }
      const info = state.providers?.[provider]
      const section = element('div', '', 'model-group')
      section.setAttribute('role', 'group')
      section.setAttribute('aria-label', providerName)
      section.hidden = !term && provider !== group
      if (term) section.append(element('div', providerName, 'cf-sidebar-label'))
      const models = modelOptions(info?.models?.filter(m => !m.hidden))
      let matches = 0
      const enabled = effective(info ? { enabled: info.enabled, overrides: info.overrides } : undefined, thread.projectId)
      const listChoices = !enabled ? [] : apiId(provider) ? models : [cliDefault, ...models]
      for (const choice of listChoices) {
        const { id, isDefault } = choice
        const name = choice.displayName || choice.name || id
        if (term && !(providerName + ' ' + name + ' ' + id).toLowerCase().includes(term)) continue
        const selected = provider === thread.provider && id === (selection.choice?.id ?? thread.model ?? '')
        const row = optionRow((choice.favorite ? '★ ' : '') + name, selected, isDefault)
        row.classList.add('model-row')
        row.id = 'model-' + provider + '-' + matches++
        row.dataset.provider = provider
        row.dataset.model = isFamilyChoice(choice) ? (selected ? (thread.model ?? choice.initial) : choice.initial) : id
        row.dataset.effort = selected && thread.effort && choice.efforts?.includes(thread.effort)
          ? thread.effort
          : choice.defaultEffort || ''
        row.setAttribute('role', 'option')
        row.setAttribute('aria-selected', String(selected))
        row.title = providerName + ' · ' + (id || t('models.usingDefault'))
        section.append(row)
        if (!section.hidden) visible.push(row)
      }
      if (!term) {
        let status = ''
        if (!enabled) status = t('models.disabled')
        else if (info?.checking) status = models.length ? '' : t('models.verifying')
        else if (!info?.available) status = info?.reason || t('models.cannotSend')
        else if (info.modelsStatus === 'loading' || info.modelsStatus === 'idle') status = t('models.loading')
        else if (info.modelError) status = info.modelError
        else if (!models.length) status = t('models.emptyCatalog')
        if (status) {
          const note = element('div', status, 'model-note')
          note.setAttribute('role', 'status')
          section.append(note)
        }
      }
      if (matches || (!term && section.childElementCount)) {
        if (!section.hidden) hasVisibleGroup = true
        children.append(section)
      }
    }
    if (!visible.length && (term || !hasVisibleGroup)) {
      children.append(element('div', anyLoading ? t('models.loading') : t('models.noMatch'), 'model-note'))
    }
    list.replaceChildren(children)
    if (reset) {
      list.scrollTop = 0
      if (!term) providerButton(group)?.scrollIntoView({ block: 'nearest' })
    }
    renderEfforts(state, thread, selection)
    place()
    const previousRow = previous
      ? visible.find(r => r.dataset.provider === previous.provider && r.dataset.model === previous.model)
      : undefined
    highlight(previousRow || visible.find(r => r.getAttribute('aria-selected') === 'true') || visible[0], !previousRow)
  }

  function loadMissing(state: ModelPickerState): void {
    if (providers.some(name => {
      const info = state.providers?.[name]
      return info?.available && info.modelsStatus === 'idle' && !info.models?.some(m => !m.custom)
    })) workspace.action('loadModels')
  }

  function sync({ state, thread, canChooseModel }: ModelPickerView): void {
    syncGroups(state)
    button.disabled = !canChooseModel || !providers.length
    if (!canChooseModel || current !== thread?.id) close()
    current = thread?.id
    if (!thread) return
    const { provider, model = '' } = thread
    const selection = selectedOption(state, thread)
    const { name, level } = selection
    const driver = driverOf(provider)
    if (button.dataset.provider !== provider) {
      button.dataset.provider = provider
      const icon = templateContent('sidebar-' + driver) ?? templateContent('sidebar-api')
      if (icon) modelIcon.replaceChildren(icon.cloneNode(true))
    }
    button.dataset.model = model
    button.dataset.effort = level
    const namedAccount = providers.some(id => id !== provider && driverOf(id) === driver)
    const providerName = labelOf(state, provider)
    const label = apiId(provider) ? providerName + ' · ' + (model ? name : t('models.choose'))
      : model && !namedAccount ? name : providerName + ' · ' + (model ? name : cliDefault.name)
    if (modelLabel.textContent !== label) modelLabel.textContent = label
    renderScale(selection)
    button.title = [canChooseModel && t('models.pick'), providerName, name, level && effortLabel(level)].filter(Boolean).join(' · ')
    button.setAttribute('aria-label', button.title)
    if (menu.hidden) return
    if (menuState(state, thread) !== signature) populate()
    loadMissing(state)
  }

  function showGroup(provider: string | undefined): void {
    const tab = providerButton(provider)
    if (!tab || tab.disabled) return
    group = provider
    search.value = ''
    populate(true)
    search.focus({ preventScroll: true })
  }

  button.addEventListener('click', () => {
    if (!menu.hidden) return close(true)
    const { state, thread } = workspace.view()
    if (!thread) return
    menu.hidden = false
    button.setAttribute('aria-expanded', 'true')
    showGroup(providers.includes(thread.provider) ? thread.provider : providers[0])
    loadMissing(state)
  })
  refresh.addEventListener('click', () => {
    search.focus({ preventScroll: true })
    workspace.action('refreshModels')
  })
  search.addEventListener('input', () => populate(true))
  list.addEventListener('pointermove', event => {
    if (!(event.target instanceof Element)) return
    const row = event.target.closest<HTMLButtonElement>('.model-row')
    if (row && row !== active) {
      navigated = true
      highlight(row)
    }
  })
  list.addEventListener('click', event => {
    if (event.target instanceof Element) choose(event.target.closest<HTMLButtonElement>('.model-row'))
  })
  menu.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    const { key, target } = event
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.metaKey || event.altKey || event.ctrlKey) return
    event.stopPropagation()
    const delta = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0
    if (target instanceof Node && efforts.contains(target)) {
      if (key === 'ArrowLeft') { event.preventDefault(); search.focus(); return }
      const rows = [...efforts.querySelectorAll('button')]
      const i = target instanceof HTMLButtonElement ? rows.indexOf(target) : -1
      const match = delta ? rows[i + delta] : key.length === 1 && key.trim()
        ? [...rows.slice(i + 1), ...rows.slice(0, i)].find(row => (row.dataset.effort ?? '').startsWith(key.toLowerCase()))
        : undefined
      if (match) { event.preventDefault(); match.focus() }
    } else if (target instanceof HTMLElement && groups.contains(target)) {
      if (key === 'ArrowRight') { event.preventDefault(); showGroup(target.dataset.cli) }
      if (delta && target.dataset.cli) {
        event.preventDefault()
        const idx = providers.indexOf(target.dataset.cli)
        if (idx >= 0 && providers.length) {
          providerButton(providers[(idx + delta + providers.length) % providers.length])?.focus()
        }
      }
    } else if (target === search) {
      if (key === 'Enter' || (key === 'ArrowRight' && !event.shiftKey && search.selectionStart === search.value.length)) {
        event.preventDefault()
        if (!event.repeat) choose(active)
      } else if (delta) {
        event.preventDefault()
        navigated = true
        if (visible.length) {
          const idx = active ? visible.indexOf(active) : -1
          highlight(visible[(idx + visible.length + delta) % visible.length], true)
        }
      } else if ((!search.value && key === 'ArrowLeft') || (!groups.hidden && key === 'Tab' && event.shiftKey)) {
        event.preventDefault()
        providerButton(group)?.focus()
      }
    }
  })
  const outside = (event: Event): void => {
    const target = event.target
    if (!menu.hidden && target instanceof Node && !button.contains(target) && !menu.contains(target)) close()
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside)
  window.addEventListener('blur', () => close())
  window.addEventListener('resize', place)
  conversation.addEventListener('scroll', place)
  new ResizeObserver(place).observe(draftBox)
  return { sync, close }
}
